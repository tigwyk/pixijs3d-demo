// Texel splatting inside @pixi/3d: perspective-stable pixel art (after Ebert, arXiv 2603.14587).
//
// 1. Capture. At a fixed point near the camera (a probe), twelve extra cameras film the scene into
//    a small cube map: six film its colour, six film it with an override shader that writes each
//    surface's distance from the probe and its normal.
// 2. Splat. A second view, drawn over the scene's own, holds one quad per captured texel. Its vertex
//    shader stands each quad in the world, on the surface the texel saw; its fragment shader paints it
//    the texel's colour. The blocks are real geometry, so they stay put as the camera turns and moves.
//
// The splat view covers the scene's own view completely. The scene's view still has to draw, because
// the probe's cameras belong to it, but nothing of its own picture is seen. So the splat view needs its
// own sky, and see-through things that cannot be splatted (the engine trail) are drawn in it directly.
import {
  BatchedMesh3D, Camera3D, Container3D, FlatMaterial, Geometry3D, instanceFetchBitGl, Matrix4, Mesh3D, MeshPass,
  passBitRegistry, RenderPassBit, View3D, type Pass3D, type ShaderBit,
} from '@pixi/3d';
import { ParticleSystem3D } from '@pixi/3d/extras';
import { RenderTexture, State, type Application, type CubeTexture } from 'pixi.js';

const DISTANCE_PASS = 'texelDistance';
/** A half-float capture cannot hold more; anything farther is drawn at this distance, in the right direction. */
const MAX_DISTANCE = 60_000;
/** The probe is replaced once the camera is this fraction of its subject distance away from it. */
const LEASH = 0.07;
/** Frames between sweeps of the scene for objects that have appeared since the last one. */
const SWEEP_FRAMES = 20;
/** How long the old probe's quads take to dissolve when the probe changes. */
const FADE_SECONDS = 0.4;

// After @pixi/3d's own solid-colour mesh shader (extras/solidMeshShader), with the colour swapped for
// the fragment's distance from the camera that draws it, and its face normal.
const distanceTemplate = {
  bindGroups: [{ name: 'global', ubo: true }, 'camera'],
  gpu: /* wgsl */ `
{{header}}
{{vertexHeader}}

@vertex
fn mainVertex(
  input: VertexInput,
  @builtin(instance_index) ii: u32,
  @builtin(vertex_index) vid: u32
) -> VertexOutput {
  var output: VertexOutput;

  var position: vec4<f32>;
  var normal = vec3<f32>(0.0);
  var tangent = vec3<f32>(0.0);

  let renderable = uRenderableStorage[uRenderableInstanceStorage[ii].id];
  let batchWorldMatrix = uRenderableStorage[0].transform;
  var modelMatrix = batchWorldMatrix * renderable.transform;

  {{vertexInput}}

  let worldPosition = modelMatrix * position;
  output.position = camera.uViewProjectionMatrix * worldPosition;
  // Relative to the camera, which interpolates exactly across a triangle; the length is taken per fragment.
  output.vFromCamera = worldPosition.xyz - camera.uCameraPosition;

  {{vertexEnd}}

  return output;
}

@fragment
fn mainFragment(input: FragmentInput) -> @location(0) vec4<f32> {
  // The face normal, from how the position changes across the screen: no vertex normals needed.
  let n = normalize(cross(dpdx(input.vFromCamera), dpdy(input.vFromCamera)));
  return vec4<f32>(min(length(input.vFromCamera), ${MAX_DISTANCE}.0), n);
}
`,
  gl: {
    vertex: /* glsl */ `#version 300 es

{{header}}

void main() {
  mat4 modelMatrix;
  vec4 position;
  vec3 normal = vec3(0.0);
  vec3 tangent = vec3(0.0);

  {{input}}

  vec4 worldPosition = modelMatrix * position;
  gl_Position = uViewProjectionMatrix * worldPosition;
  vFromCamera = worldPosition.xyz - uCameraPosition;

  {{end}}
}`,
    fragment: /* glsl */ `#version 300 es
out vec4 fragColor;

{{header}}

void main() {
  vec3 n = normalize(cross(dFdx(vFromCamera), dFdy(vFromCamera)));
  fragColor = vec4(min(length(vFromCamera), ${MAX_DISTANCE}.0), n);
}`,
  },
};

const distanceBit: ShaderBit = {
  name: 'texelDistance',
  interStage: { vFromCamera: 'vec3<f32>' },
};

// The quad's `position.xy` is its corner on the cube face, from -1 to 1; `uv` is its texel's centre
// in the capture, the same at all four corners, so the whole quad is one colour.
const splatBit: ShaderBit = {
  name: 'texelSplat',
  bindings: { material: { probe: 'vec4<f32>', faceRight: 'vec4<f32>', faceUp: 'vec4<f32>', faceForward: 'vec4<f32>', fade: 'vec4<f32>' } },
  textures: ['splatColor', 'splatDist'],
  gpu: {
    vertex: {
      beforeTransform: /* wgsl */ `{
        let splatTexel = sampleSplatDistDirect(uv);
        let splatForward = material.faceForward.xyz;
        let splatCentre = normalize(material.faceRight.xyz * (uv.x * 2.0 - 1.0) + material.faceUp.xyz * (1.0 - uv.y * 2.0) + splatForward);
        let splatRay = normalize(material.faceRight.xyz * position.x + material.faceUp.xyz * position.y + splatForward);
        // Lay the quad in the surface's own plane: each corner is where its ray from the probe meets
        // the plane through the texel's centre. Neighbours on one flat face then join with no gap.
        let splatFacing = dot(splatTexel.gba, splatCentre);
        var splatReach = splatTexel.r * splatFacing / dot(splatTexel.gba, splatRay);
        // Seen nearly edge-on, the plane carries the corners far past the end of the real surface, which
        // shows as a smear trailing off the object; such a texel gets a quad facing the probe instead.
        // The test uses the texel's centre, so all four corners agree: deciding corner by corner twists the quad.
        if (abs(splatFacing) < 0.2) {
          splatReach = splatTexel.r * dot(splatCentre, splatForward) / dot(splatRay, splatForward);
        }
        position = vec4<f32>(material.probe.xyz + splatRay * splatReach * material.fade.y, 1.0);
      }`,
    },
    fragment: {
      material: /* wgsl */ `{
        // The capture is a finished picture; decodeColor takes it back to the light this view works in.
        albedo = decodeColor(sampleSplatColor(input.vUV).rgb);
        // A number per texel, the same for the whole quad, so a fading probe loses whole blocks at a time.
        let splatDice = fract(sin(dot(floor(input.vUV * material.fade.z), vec2<f32>(12.9898, 78.233))) * 43758.5453);
        alpha = step(0.001, sampleSplatDist(input.vUV).r) * step(material.fade.x, splatDice);
      }`,
    },
  },
  gl: {
    vertex: {
      beforeTransform: /* glsl */ `{
        vec4 splatTexel = sampleSplatDistDirect(uv);
        vec3 splatForward = material.faceForward.xyz;
        vec3 splatCentre = normalize(material.faceRight.xyz * (uv.x * 2.0 - 1.0) + material.faceUp.xyz * (1.0 - uv.y * 2.0) + splatForward);
        vec3 splatRay = normalize(material.faceRight.xyz * position.x + material.faceUp.xyz * position.y + splatForward);
        float splatFacing = dot(splatTexel.gba, splatCentre);
        float splatReach = splatTexel.r * splatFacing / dot(splatTexel.gba, splatRay);
        if (abs(splatFacing) < 0.2) {
          splatReach = splatTexel.r * dot(splatCentre, splatForward) / dot(splatRay, splatForward);
        }
        position = vec4(material.probe.xyz + splatRay * splatReach * material.fade.y, 1.0);
      }`,
    },
    fragment: {
      material: /* glsl */ `{
        albedo = decodeColor(sampleSplatColor(vUV).rgb);
        float splatDice = fract(sin(dot(floor(vUV * material.fade.z), vec2(12.9898, 78.233))) * 43758.5453);
        alpha = step(0.001, sampleSplatDist(vUV).r) * step(material.fade.x, splatDice);
      }`,
    },
  },
};

/** One quad per texel of an n-by-n face. */
function faceGeometry(n: number): Geometry3D {
  const positions = new Float32Array(n * n * 4 * 3);
  const uvs = new Float32Array(n * n * 4 * 2);
  const indices = new Uint32Array(n * n * 6);
  for (let j = 0, quad = 0; j < n; j++) {
    for (let i = 0; i < n; i++, quad++) {
      // The capture is stored top-down, so row 0 is the top of the face.
      const x0 = (i / n) * 2 - 1, x1 = ((i + 1) / n) * 2 - 1;
      const y0 = 1 - (j / n) * 2, y1 = 1 - ((j + 1) / n) * 2;
      positions.set([x0, y0, 0, x1, y0, 0, x1, y1, 0, x0, y1, 0], quad * 12);
      const u = (i + 0.5) / n, v = (j + 0.5) / n;
      uvs.set([u, v, u, v, u, v, u, v], quad * 8);
      const a = quad * 4;
      indices.set([a, a + 3, a + 1, a + 1, a + 3, a + 2], quad * 6);
    }
  }
  return new Geometry3D({ positions, uvs, indices });
}

type Triple = readonly [number, number, number];
/** Each cube face, in the viewer's own terms: the way its cameras look, and which way is up for them. */
const FACES: readonly { forward: Triple; up: Triple }[] = [
  { forward: [1, 0, 0], up: [0, 1, 0] },
  { forward: [-1, 0, 0], up: [0, 1, 0] },
  { forward: [0, 1, 0], up: [0, 0, 1] },
  { forward: [0, -1, 0], up: [0, 0, -1] },
  { forward: [0, 0, 1], up: [0, 1, 0] },
  { forward: [0, 0, -1], up: [0, 1, 0] },
];

export interface TexelSplatOptions {
  /** Drawn behind the quads. */
  background: CubeTexture;
  /** Post effects for the finished picture, such as bloom. */
  effects?: Pass3D[];
  /** Texels across one cube face; fewer means bigger blocks. */
  size?: number;
}

export interface TexelSplat {
  /** Passes the scene's view needs so the probe's cameras draw. */
  readonly passes: Pass3D[];
  /** For things drawn as they are, over the quads: anything see-through. Position it as the scene positions them. */
  readonly overlay: Container3D;
  /** Keep the splat in step with the scene. Call once a frame, after the camera has moved. */
  update(subjectDistance: number, seconds: number): void;
}

/** @param scene - the view holding the real scene; the splat view is added to the stage just above it */
export function createTexelSplat(app: Application, scene: View3D, { background, effects = [], size = 224 }: TexelSplatOptions): TexelSplat {
  // cull off: the quads move in the shader, so their bounds mean nothing
  const view = new View3D({ autoResize: true, cull: 'off', background, passes: effects });
  view.eventMode = 'none'; // clicks belong to the scene underneath
  app.stage.addChildAt(view, app.stage.getChildIndex(scene) + 1);
  const overlay = new Container3D();
  view.root.addChild(overlay);

  const state = new State();
  state.depthTest = true;
  state.culling = true;
  state.blend = false;
  const distanceDescriptor = {
    state,
    shaderDescriptor: { bitsGpu: [distanceBit], bitsGl: [instanceFetchBitGl, distanceBit], template: distanceTemplate },
  };

  const geometry = faceGeometry(size);
  const lens = { fov: 90, near: scene.camera.near, far: scene.camera.far };
  let firstDistancePass = true;

  /** One probe: its twelve cameras, their passes, and the six meshes of quads that show what they saw. */
  function createProbe() {
    const passes: MeshPass[] = [];
    const cameras: Camera3D[] = [];
    const materials: FlatMaterial[] = [];
    const meshes = new Container3D();
    view.root.addChild(meshes);
    for (const { forward, up } of FACES) {
      // Float, so glow brighter than white survives the capture for the bloom to find.
      const color = RenderTexture.create({ width: size, height: size, scaleMode: 'nearest', format: 'rgba16float' });
      const distance = RenderTexture.create({ width: size, height: size, scaleMode: 'nearest', format: 'rgba16float' });
      const colorCamera = new Camera3D({ ...lens, renderTexture: color });
      const distanceCamera = new Camera3D({ ...lens, renderTexture: distance });
      scene.root.addChild(colorCamera, distanceCamera);
      cameras.push(colorCamera, distanceCamera);
      passes.push(
        new MeshPass({ name: 'opaque', camera: colorCamera }),
        new MeshPass({ name: 'transparent', camera: colorCamera, sort: 'distance' }),
        // Passes that share a name share one shader, and only the first may bring it.
        new MeshPass({ name: DISTANCE_PASS, camera: distanceCamera, descriptor: firstDistancePass ? distanceDescriptor : undefined }),
      );
      firstDistancePass = false;

      const material = new FlatMaterial({
        extraBits: [splatBit],
        textures: { splatColor: color, splatDist: distance },
        alphaMode: 'mask',
        doubleSided: true,
        fog: false,
      });
      materials.push(material); // its face directions are set when the probe is placed
      meshes.addChild(new Mesh3D({ geometry, material }));
    }
    return {
      passes,
      meshes,
      at: { x: NaN, y: 0, z: 0 },
      /**
       * Place the probe, with its cube map turned to face the way the viewer is looking. `axes` is the
       * viewer's world matrix. Lined up like this, the blocks start out square to the screen; on a cube
       * fixed to the world's axes they sit at whatever angle the viewer happens to be at, and every edge
       * comes out as a diagonal sawtooth.
       */
      moveTo(x: number, y: number, z: number, axes: ArrayLike<number>): void {
        Object.assign(this.at, { x, y, z });
        // A face direction in the viewer's terms, turned into the world's by the matrix's three axes.
        const turn = ([a, b, c]: Triple): number[] => [0, 1, 2].map((i) => axes[i] * a + axes[4 + i] * b + axes[8 + i] * c);
        FACES.forEach((face, index) => {
          const forward = turn(face.forward), up = turn(face.up);
          // A camera's right is forward x up, as for any camera looking down its own -Z.
          const right = [forward[1] * up[2] - forward[2] * up[1], forward[2] * up[0] - forward[0] * up[2], forward[0] * up[1] - forward[1] * up[0]];
          for (const camera of [cameras[index * 2], cameras[index * 2 + 1]]) {
            camera.position.set(x, y, z);
            camera.lookAt({ x: x + forward[0], y: y + forward[1], z: z + forward[2] }, { x: up[0], y: up[1], z: up[2] });
          }
          const data = materials[index].data;
          data.probe = [x, y, z, 0];
          data.faceRight = [...right, 0];
          data.faceUp = [...up, 0];
          data.faceForward = [...forward, 0];
        });
      },
      /** Whether its cameras film. A probe that stops keeps its last picture, so stop it only once hidden. */
      setFilming(on: boolean): void {
        for (const pass of passes) pass.enabled = on;
      },
      /** 0 shows every quad; toward 1 they drop out a texel at a time. `lifted` draws it just in front of the other probe's quads. */
      setFade(amount: number, lifted: boolean): void {
        for (const material of materials) material.data.fade = [amount, lifted ? 0.999 : 1, size, 0];
      },
    };
  }

  // Two probes take turns. When the camera strays from the one in use, the other starts filming from
  // the camera's new place and is shown at once; the old one dissolves away over it. The old one keeps
  // filming until it is gone: a stopped probe shows things where they were, which reads as a ghost
  // trail behind anything moving.
  let current = createProbe(), fading = createProbe();
  current.setFade(0, false);
  fading.setFade(0, false);
  fading.setFilming(false);
  fading.meshes.visible = false;
  let fade = 0; // how far the old probe has dissolved; 0 when no change is under way

  // A surface is only splatted if it is in the distance pass, and nothing joins that by itself.
  const distanceBitMask = passBitRegistry.getOrAllocate(DISTANCE_PASS);
  const joined = new WeakSet<Container3D>();
  function join(node: Container3D): void {
    if (!joined.has(node)) {
      joined.add(node);
      if (node instanceof BatchedMesh3D) {
        // shortcut: assumes every slot is opaque, which is true of the asteroid field, the only batch
        for (let i = 0; i < node.size; i++) node.setPassesAt(i, RenderPassBit.OPAQUE | distanceBitMask);
      } else if (node instanceof Mesh3D && !(node instanceof ParticleSystem3D) && node.material?.alphaMode !== 'blend') {
        node.enablePass(DISTANCE_PASS); // see-through things keep to the scene's own view
      }
    }
    for (const child of node.children) join(child as Container3D);
  }

  const axes = new Matrix4();
  let frame = 0;
  return {
    passes: [...current.passes, ...fading.passes],
    overlay,
    update(subjectDistance, seconds) {
      const from = scene.camera, to = view.camera;
      to.position.copyFrom(from.position);
      to.quaternion.copyFrom(from.quaternion);
      to.fov = from.fov;
      to.near = from.near;
      to.far = from.far;

      const eye = from.position;
      const away = Math.hypot(eye.x - current.at.x, eye.y - current.at.y, eye.z - current.at.z);
      if (!(away <= Math.max(1, subjectDistance * LEASH))) {
        const first = Number.isNaN(current.at.x);
        if (!first) [current, fading] = [fading, current];
        current.moveTo(eye.x, eye.y, eye.z, from.getGlobalTransform(axes).elements);
        current.setFilming(true);
        current.setFade(0, false);
        current.meshes.visible = true;
        if (!first) fade = 1 / 60; // not 0, which means no change is under way
      } else if (fade > 0) {
        fade += seconds / FADE_SECONDS;
        if (fade >= 1) {
          fade = 0;
          fading.meshes.visible = false;
          fading.setFilming(false);
        }
      }
      if (fade > 0) fading.setFade(fade, true);

      if (frame++ % SWEEP_FRAMES === 0) join(scene.root);
    },
  };
}
