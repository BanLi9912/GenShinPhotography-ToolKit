/**
 * 超分推理子进程（由 superresNative.ts fork，一个进程只服务一种后端）。
 *
 * 为什么单独一个进程：显卡驱动出错可能直接带崩整个进程，隔离后只损失这一次推理，
 * 本地服务不受影响。用纯 .mjs 是因为要由 Node 直接执行（Node 20 不能直接跑 .ts）。
 *
 * 消息：{ id, ep, gpu, model, file, data: Float32Array, w, h }（gpu = { index, key }）
 *   → { id, ok: true, data: Uint8Array, outW, outH, ms } | { id, ok: false, error }
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as ort from "onnxruntime-node";

/**
 * DirectML 会把负值 Pad（CUNet 用它裁边）算错且不报错，必须先换成等价的 Slice。
 * 只处理逐个核对过的模型文件：校验值不符就拒绝走 DirectML。
 */
const DML_MODEL_SHA256 = {
  "up2x-latest-no-denoise": "0eb8351ee8d3bb74435b9155f571db5aaafc6c7fad400825dba37e34ae914811",
  "up2x-latest-denoise1x": "d8d076ee2257285ffd7b2e46a010962c38f5f68438926e4ee214484d3cb5b136",
  "up2x-latest-denoise2x": "e312ac4d4f6d6ca01d72f1d5fc09f7a3ce2044bae703eff628dfcd24237a2970",
  "up2x-latest-denoise3x": "7d9c94c39d5df426382a85c02c05595984fd9dea332d2b4e81c82e18a64b7f8f",
};
/** 上述模型里四个负值 Pad 的四边裁剪量，按节点顺序 */
const CROPS = [4, 16, 20, 4];

/* ---- 最小 protobuf 读写：只够替换 ONNX 图里的节点，不引依赖 ---- */

function varint(n) {
  const out = [];
  do {
    const low = n % 128;
    n = Math.floor(n / 128);
    out.push(n > 0 ? low + 128 : low);
  } while (n > 0);
  return Buffer.from(out);
}
const bytesField = (no, bytes) =>
  Buffer.concat([varint(no * 8 + 2), varint(bytes.length), bytes]);
const textField = (no, text) => bytesField(no, Buffer.from(text));

/** 逐字段遍历：raw 是含标签的原始字节，value 只在长度分隔类型时有值 */
function* fieldsOf(buf) {
  let pos = 0;
  const read = () => {
    let result = 0;
    let scale = 1;
    let byte;
    do {
      byte = buf[pos++];
      result += (byte & 127) * scale;
      scale *= 128;
    } while (byte & 128);
    return result;
  };
  while (pos < buf.length) {
    const start = pos;
    const key = read();
    const wire = key & 7;
    let value = null;
    if (wire === 0) read();
    else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else if (wire === 2) {
      const length = read();
      value = buf.subarray(pos, pos + length);
      pos += length;
    } else throw new Error("模型文件格式无法识别");
    yield { no: Math.floor(key / 8), value, raw: buf.subarray(start, pos) };
  }
}

function int64Tensor(name, values) {
  const raw = Buffer.alloc(values.length * 8);
  values.forEach((v, i) => raw.writeBigInt64LE(BigInt(v), i * 8));
  // TensorProto：1=dims、2=data_type(7=INT64)、8=name、9=raw_data
  return Buffer.concat([
    Buffer.from([8, values.length, 16, 7]),
    textField(8, name),
    bytesField(9, raw),
  ]);
}

/** 把四个负值 Pad 换成 Slice；结构与预期不符就抛错 */
function replaceNegativePads(model) {
  let replaced = 0;
  const patchNode = (node) => {
    const inputs = [];
    const outputs = [];
    let op = "";
    let mode = "constant";
    // NodeProto：1=input、2=output、4=op_type、5=attribute；AttributeProto：1=name、4=s
    for (const f of fieldsOf(node)) {
      if (f.no === 1) inputs.push(f.value.toString());
      else if (f.no === 2) outputs.push(f.value.toString());
      else if (f.no === 4) op = f.value.toString();
      else if (f.no === 5) {
        const attr = [...fieldsOf(f.value)];
        if (attr.find((a) => a.no === 1)?.value.toString() === "mode") {
          mode = attr.find((a) => a.no === 4)?.value.toString() ?? mode;
        }
      }
    }
    if (op !== "Pad" || mode !== "constant") return null;
    const crop = CROPS[replaced];
    if (crop === undefined) throw new Error("模型结构与预期不符");
    const id = `ystk_crop${replaced++}`;
    const slice = Buffer.concat([
      ...[inputs[0], `${id}_starts`, `${id}_ends`, `${id}_axes`].map((n) => textField(1, n)),
      textField(2, outputs[0]),
      textField(4, "Slice"),
    ]);
    return { slice, id, crop };
  };

  const patchGraph = (graph) => {
    const parts = [];
    // GraphProto：1=node、5=initializer
    for (const f of fieldsOf(graph)) {
      const patch = f.no === 1 ? patchNode(f.value) : null;
      if (!patch) {
        parts.push(f.raw);
        continue;
      }
      const { slice, id, crop } = patch;
      parts.push(
        bytesField(1, slice),
        bytesField(5, int64Tensor(`${id}_starts`, [crop, crop])),
        bytesField(5, int64Tensor(`${id}_ends`, [-crop, -crop])),
        bytesField(5, int64Tensor(`${id}_axes`, [2, 3])),
      );
    }
    return Buffer.concat(parts);
  };

  // ModelProto：7=graph
  const out = [...fieldsOf(model)].map((f) =>
    f.no === 7 ? bytesField(7, patchGraph(f.value)) : f.raw,
  );
  if (replaced !== CROPS.length) throw new Error("模型结构与预期不符");
  return Buffer.concat(out);
}

/* ---- 推理 ---- */

let loaded = null;

async function ensureSession(ep, gpu, model, file) {
  // 编号和名称都要对上：接线变化后同一编号可能换成另一张卡
  const key = `${ep}:${gpu.index}:${gpu.key}:${model}`;
  if (loaded?.key === key) return loaded.session;
  await loaded?.session.release().catch(() => {});
  loaded = null;
  let bytes = await readFile(file);
  if (ep === "dml") {
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (DML_MODEL_SHA256[model] !== sha) throw new Error("模型文件未经核对，不使用 DirectML");
    bytes = replaceNegativePads(bytes);
  }
  const session = await ort.InferenceSession.create(bytes, {
    executionProviders: [ep === "dml" ? { name: "dml", deviceId: gpu.index } : ep],
    graphOptimizationLevel: "all",
    logSeverityLevel: 3,
  });
  loaded = { key, session };
  return session;
}

async function run(msg) {
  const session = await ensureSession(msg.ep, msg.gpu, msg.model, msg.file);
  const input = new ort.Tensor("float32", msg.data, [1, 3, msg.h, msg.w]);
  const started = performance.now();
  const result = await session.run({ [session.inputNames[0]]: input });
  const ms = performance.now() - started;
  const output = result[session.outputNames[0]];
  // 2x 模型在图内已取整成 uint8；换成别的类型说明模型不是预期的那个
  if (output.type !== "uint8") throw new Error("模型输出类型与预期不符");
  return { data: output.data, outH: output.dims[2], outW: output.dims[3], ms };
}

process.on("message", (msg) => {
  run(msg).then(
    (r) => process.send({ id: msg.id, ok: true, ...r }),
    (e) => process.send({ id: msg.id, ok: false, error: e instanceof Error ? e.message : String(e) }),
  );
});
// 父进程退出时一起退出，不留孤儿进程
process.on("disconnect", () => process.exit(0));
