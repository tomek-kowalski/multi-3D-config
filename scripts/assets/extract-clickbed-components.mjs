/**
 * Asset preparation (run after convert-clickbed.mjs; never during a request):
 *
 *   node scripts/assets/extract-clickbed-components.mjs
 *
 * Reads every converted ClickBed GLB (public/models/clickbed/<model>/<size>.glb) and writes
 * src/domain/beds/data/clickbedComponents.json: for each model, size and state, the bounds (millimetres,
 * module frame: origin at the carcass back-left-bottom corner, +x width, +y up, +z towards the room) and
 * triangle count of each component mesh the converter produced — body (carcass), front (front panels /
 * bed base), mattress, hardware (lifting mechanism and fittings). Bounds come from the glTF POSITION
 * accessors' min/max (exact for the mesh, no geometry processing).
 *
 * Materials: the supplied source files of these models (OBJ/MTL and 3DS, "Modele 3D łóżka Transforms")
 * carry only a placeholder material ("None", grey) — verified for every size — and no textures. The GLB
 * materials are neutral placeholders written by convert-clickbed.mjs. They are therefore recorded as NOT
 * authored: no colour, decor or finish of the mattress or the mechanism is derived from the assets.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MODELS_DIR = join(ROOT, "public/models/clickbed");
const OUT = join(ROOT, "src/domain/beds/data/clickbedComponents.json");

const round = (v) => Math.round(v * 10) / 10;

function readGltf(file) {
  const buf = readFileSync(file);
  if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error(`${file}: not a GLB`);
  const jsonLength = buf.readUInt32LE(12);
  return JSON.parse(buf.subarray(20, 20 + jsonLength).toString("utf8"));
}

function components(gltf, file) {
  const states = {};
  for (const node of gltf.nodes ?? []) {
    const match = /^(folded|unfolded):(body|front|mattress|hardware)$/.exec(node.name ?? "");
    if (!match || node.mesh === undefined) continue;
    if (node.translation || node.rotation || node.scale || node.matrix) throw new Error(`${file}: ${node.name} has a transform; bounds would need it`);
    const [, state, slot] = match;
    let min = [Infinity, Infinity, Infinity];
    let max = [-Infinity, -Infinity, -Infinity];
    let triangles = 0;
    for (const primitive of gltf.meshes[node.mesh].primitives) {
      const position = gltf.accessors[primitive.attributes.POSITION];
      if (!position.min || !position.max) throw new Error(`${file}: ${node.name} POSITION without min/max`);
      min = min.map((v, i) => Math.min(v, position.min[i]));
      max = max.map((v, i) => Math.max(v, position.max[i]));
      triangles += (primitive.indices !== undefined ? gltf.accessors[primitive.indices].count : position.count) / 3;
    }
    (states[state] ??= {})[slot] = {
      min: min.map((v) => round(v * 1000)),
      size: max.map((v, i) => round((v - min[i]) * 1000)),
      triangles,
    };
  }
  return states;
}

const models = {};
for (const model of readdirSync(MODELS_DIR).sort()) {
  for (const file of readdirSync(join(MODELS_DIR, model)).filter((f) => f.endsWith(".glb")).sort()) {
    const size = file.replace(/\.glb$/, "");
    (models[model] ??= {})[size] = components(readGltf(join(MODELS_DIR, model, file)), file);
  }
}

const out = {
  source: "public/models/clickbed/*/*.glb (convert-clickbed.mjs from 'Modele 3D łóżka Transforms')",
  generatedBy: "scripts/assets/extract-clickbed-components.mjs",
  frame: "millimetres; origin at the carcass back-left-bottom corner; +x width, +y up, +z towards the room",
  slots: {
    body: "carcass (wall cabinet housing the bed)",
    front: "front panels: the visible front of the folded bed, the bed base when unfolded",
    mattress: "mattress (a separate mesh only where the model shows it)",
    hardware: "lifting mechanism and fittings",
  },
  materials: {
    authored: false,
    note: "The supplied OBJ/MTL and 3DS files of these models contain only a placeholder material ('None', grey) and no textures; the GLB materials are placeholders of the converter. No colour, decor or finish is taken from the assets.",
  },
  models,
};
writeFileSync(OUT, `${JSON.stringify(out, null, 1)}\n`);
console.log(`${OUT}: ${Object.values(models).reduce((n, sizes) => n + Object.keys(sizes).length, 0)} model sizes`);
