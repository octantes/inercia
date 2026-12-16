// wgslsrc is the shader source for the WebGPU backend: WGSL and its entry points
// owns shader source text only

// CONTRACT: SHADERS -> { WGSL, AO_WGSL, EFFECT_PREFIX, EFFECT_SUFFIX }

// INVARIANTS
// SHADERS is plain source text: nothing here builds pipelines or reads state; the WebGPU backend does
// in WGSL bind group 0 is per frame (camera, lights, shadow map), 1 per material, 2 per draw; layouts follow it
// an effect is EFFECT_PREFIX + the effect's wgsl body + EFFECT_SUFFIX
// an effect reads source and up to two inputs, input0 and input1, through sourceSampler; a missing input reads source
// data holds the run's data, four floats a texel in one row, read with textureLoad(data, vec2<i32>(i, 0), 0)

export const SHADERS = {
  WGSL: `
struct FrameUniforms { projection: mat4x4<f32>, view: mat4x4<f32>, lightViewProj: mat4x4<f32>, cameraPos: vec4<f32> };
@group(0) @binding(0) var<uniform> frame: FrameUniforms;

struct LightUniforms {
  ambient: vec4<f32>,
  dirDir: vec4<f32>,
  dirColor: vec4<f32>,
  pointCount: i32,
  spotCount: i32,
  hasShadow: i32,
  pad: i32,
};
@group(0) @binding(1) var<uniform> lights: LightUniforms;

struct MaterialUniforms {
  color: vec4<f32>,
  emissive: vec4<f32>,
  params: vec4<f32>,
  flags: vec4<f32>,
};
@group(1) @binding(0) var<uniform> material: MaterialUniforms;
@group(1) @binding(1) var matSampler: sampler;
@group(1) @binding(2) var matTexture: texture_2d<f32>;
@group(1) @binding(3) var maskTexture: texture_2d<f32>;

struct DrawUniforms {
  model: mat4x4<f32>,
  normalMatrix: mat3x3<f32>,
  receiveShadow: f32,
  color: vec4<f32>,
  skin: vec4<f32>,
};
@group(2) @binding(0) var<uniform> draw: DrawUniforms;

@group(0) @binding(2) var<storage, read> pointLights: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> spotLights: array<vec4<f32>>;
@group(0) @binding(4) var shadowMap: texture_depth_2d;
@group(0) @binding(5) var shadowSampler: sampler_comparison;
@group(0) @binding(6) var<storage, read> joints: array<mat4x4<f32>>;
@group(0) @binding(7) var aoMap: texture_2d<f32>;   // bounce light / 4 in rgb and occlusion in alpha per pixel, or 1x1 (0, 0, 0, 1) when both are off

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) normal: vec3<f32>,
  @location(1) uv: vec2<f32>,
  @location(2) worldPos: vec3<f32>,
  @location(3) tint: vec4<f32>,
  @location(4) maskUv: vec2<f32>,
};

struct VIn {
  @location(0) pos: vec3<f32>,
  @location(1) nrm: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) i0: vec4<f32>,
  @location(4) i1: vec4<f32>,
  @location(5) i2: vec4<f32>,
  @location(6) i3: vec4<f32>,
  @location(7) tint: vec4<f32>,
  @location(8) uvRect: vec4<f32>,
  @location(9) maskRect: vec4<f32>,
  @location(10) joints: vec4<f32>,
  @location(11) weights: vec4<f32>,
};

fn skinMatrix(v: VIn) -> mat4x4<f32> {
  if (draw.skin.y < 0.5) {
    return mat4x4<f32>(vec4<f32>(1.0, 0.0, 0.0, 0.0), vec4<f32>(0.0, 1.0, 0.0, 0.0), vec4<f32>(0.0, 0.0, 1.0, 0.0), vec4<f32>(0.0, 0.0, 0.0, 1.0));
  }
  let base = u32(draw.skin.x);
  return v.weights.x * joints[base + u32(v.joints.x)] + v.weights.y * joints[base + u32(v.joints.y)]
       + v.weights.z * joints[base + u32(v.joints.z)] + v.weights.w * joints[base + u32(v.joints.w)];
}

fn normalOf(m: mat4x4<f32>, n: vec3<f32>) -> vec3<f32> {
  let a = m[0].xyz;
  let b = m[1].xyz;
  let c = m[2].xyz;
  return mat3x3<f32>(cross(b, c), cross(c, a), cross(a, b)) * n * sign(dot(a, cross(b, c)));
}

fn surface(v: VIn, out: ptr<function, VSOut>) {
  (*out).uv = v.uvRect.xy + v.uv * v.uvRect.zw;
  (*out).maskUv = v.maskRect.xy + v.uv * v.maskRect.zw;
  (*out).tint = v.tint;
}

@vertex
fn vs_main(v: VIn) -> VSOut {
  var out: VSOut;
  let model = draw.model * mat4x4<f32>(v.i0, v.i1, v.i2, v.i3);
  let skin = skinMatrix(v);
  let worldPos = model * skin * vec4<f32>(v.pos, 1.0);
  out.pos = frame.projection * frame.view * worldPos;
  out.normal = normalOf(model, (skin * vec4<f32>(v.nrm, 0.0)).xyz);
  out.worldPos = worldPos.xyz;
  surface(v, &out);
  return out;
}

@vertex
fn vs_sprite(v: VIn) -> VSOut {
  var out: VSOut;
  let model = draw.model * mat4x4<f32>(v.i0, v.i1, v.i2, v.i3);
  let center = frame.view * model * vec4<f32>(0.0, 0.0, 0.0, 1.0);
  let viewPos = center + vec4<f32>(v.pos.x * length(model[0].xyz), v.pos.y * length(model[1].xyz), 0.0, 0.0);
  out.pos = frame.projection * viewPos;
  out.normal = -vec3<f32>(frame.view[0].z, frame.view[1].z, frame.view[2].z);
  out.worldPos = (model * vec4<f32>(0.0, 0.0, 0.0, 1.0)).xyz;
  surface(v, &out);
  return out;
}

@vertex
fn vs_skybox(v: VIn) -> VSOut {
  var out: VSOut;
  let model = draw.model * mat4x4<f32>(v.i0, v.i1, v.i2, v.i3);
  let worldPos = model * vec4<f32>(v.pos, 1.0);
  var viewNoTrans = frame.view;
  viewNoTrans[3] = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  let clip = frame.projection * viewNoTrans * worldPos;
  out.pos = vec4<f32>(clip.x, clip.y, clip.w, clip.w);
  out.normal = normalOf(model, v.nrm);
  out.worldPos = worldPos.xyz;
  surface(v, &out);
  return out;
}

fn coneSmoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
  if (edge0 == edge1) { return select(0.0, 1.0, x >= edge0); }
  let t = clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

@vertex
fn vs_shadow(v: VIn) -> VSOut {
  var out: VSOut;
  let model = draw.model * mat4x4<f32>(v.i0, v.i1, v.i2, v.i3);
  let worldPos = model * skinMatrix(v) * vec4<f32>(v.pos, 1.0);
  out.pos = frame.lightViewProj * worldPos;
  out.normal = v.nrm;
  out.worldPos = worldPos.xyz;
  surface(v, &out);
  return out;
}

@fragment
fn fs_shadow(in: VSOut) {
  if (material.params.z == 1.0) {
    let t = textureSample(matTexture, matSampler, in.uv);
    let m = textureSample(maskTexture, matSampler, in.maskUv);
    if (draw.color.a * in.tint.a * t.a * m.a < material.params.y) { discard; }
  }
}

@fragment
fn fs_main(in: VSOut) -> @location(0) vec4<f32> {
  let normal = normalize(in.normal);
  var t = textureSample(matTexture, matSampler, in.uv);
  t.a *= textureSample(maskTexture, matSampler, in.maskUv).a;
  let base = draw.color * in.tint;
  let albedo = base.rgb * t.rgb;
  var light = vec3<f32>(0.0);

  // shadow factor for directional light
  var shadowFactor = 1.0;
  if (lights.hasShadow == 1 && material.flags.x > 0.5 && draw.receiveShadow > 0.5) {
    // texel size in metres and depth per metre, read off the orthographic light matrix
    let m = frame.lightViewProj;
    let shadowRes = f32(textureDimensions(shadowMap).x);
    let texelWorld = 2.0 / (length(vec3<f32>(m[0][0], m[1][0], m[2][0])) * shadowRes);
    let depthPerMetre = length(vec3<f32>(m[0][2], m[1][2], m[2][2]));
    let facing = clamp(dot(normal, -lights.dirDir.xyz), 0.0, 1.0);
    let offsetPos = in.worldPos + normal * texelWorld * (0.5 + 1.5 * (1.0 - facing));
    let lightClip = m * vec4<f32>(offsetPos, 1.0);
    let ndc = lightClip.xyz / lightClip.w;
    let scoord = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    let refDepth = ndc.z;
    if (scoord.x >= 0.0 && scoord.x <= 1.0 && scoord.y >= 0.0 && scoord.y <= 1.0 && refDepth >= 0.0 && refDepth <= 1.0) {
      // slope-scaled: across the 3x3 taps depth changes by tan(angle) per texel, so grazing light needs more
      let slope = min(sqrt(max(1.0 - facing * facing, 0.0)) / max(facing, 0.05), 8.0);
      let bias = texelWorld * depthPerMetre * (1.0 + 1.5 * slope);
      var sh = 0.0;
      let ts = 1.0 / shadowRes;
      for (var sx = -1; sx <= 1; sx++) {
        for (var sy = -1; sy <= 1; sy++) {
          sh += textureSampleCompareLevel(shadowMap, shadowSampler, scoord + vec2<f32>(f32(sx), f32(sy)) * ts, refDepth - bias);
        }
      }
      // fade out over the outer tenth of the box, so the end of shadow coverage is a falloff, not a cut
      let edge = min(min(scoord.x, 1.0 - scoord.x), min(scoord.y, 1.0 - scoord.y));
      shadowFactor = mix(1.0, sh / 9.0, smoothstep(0.0, 0.1, edge));
    }
  }

  // directional
  let metallic = material.emissive.w;
  let roughness = max(material.params.x, 0.04);
  let F0 = mix(vec3<f32>(0.04), albedo, metallic);
  let viewDirLen = frame.cameraPos.xyz - in.worldPos;
  let vLen = length(viewDirLen);
  let viewDir = select(normal, viewDirLen / vLen, vLen > 1e-6);
  let lightDir = -lights.dirDir.xyz;
  let NdotL = max(dot(normal, lightDir), 0.0);
  if (NdotL > 0.0) {
    let halfVec = lightDir + viewDir;
    let hLen = length(halfVec);
    let halfDir = select(normal, halfVec / hLen, hLen > 1e-6);
    let NdotH = max(dot(normal, halfDir), 0.0);
    let NdotV = max(dot(normal, viewDir), 0.0);
    let alpha = roughness * roughness;
    let alpha2 = alpha * alpha;
    let denom = (NdotH * NdotH * (alpha2 - 1.0) + 1.0);
    let D = alpha2 / (3.14159 * denom * denom);
    let k = (roughness + 1.0) * (roughness + 1.0) / 8.0;
    let Gv = NdotV / (NdotV * (1.0 - k) + k);
    let Gl = NdotL / (NdotL * (1.0 - k) + k);
    let G = Gv * Gl;
    let F = F0 + (vec3<f32>(1.0) - F0) * pow(1.0 - max(dot(halfDir, viewDir), 0.0), 5.0);
    let kD = (vec3<f32>(1.0) - F) * (1.0 - metallic);
    let spec = (D * G * F) / (4.0 * NdotV * NdotL + 0.001);
    let radiance = lights.dirColor.rgb * lights.dirDir.a * shadowFactor;
    light += (kD * albedo / 3.14159 + spec) * radiance * NdotL;
  }
  // hemispheric ambient: full on up-facing surfaces, 0.8 on walls, 0.6 underneath, and the bright sky around
  // the sun lifts faces turned toward it, so two surfaces in shadow still read apart
  let skyward = mix(0.6, 1.0, normal.y * 0.5 + 0.5);
  let sunward = dot(normal, -lights.dirDir.xyz) * 0.5 + 0.5;
  let ambientLight = lights.ambient.rgb * lights.ambient.a * skyward + lights.dirColor.rgb * lights.dirDir.a * 0.18 * sunward * sunward;
  // indirect light: sky ambient plus one sun bounce, both darkened by occlusion; never the sun itself
  let aoSize = vec2<i32>(textureDimensions(aoMap));
  let indirect = textureLoad(aoMap, min(vec2<i32>(in.pos.xy), aoSize - vec2<i32>(1)), 0);
  light += (1.0 - metallic) * albedo * (ambientLight + indirect.rgb * (4.0 / 3.14159)) * indirect.a;

  // point lights
  for (var i = 0; i < lights.pointCount; i++) {
    let base = i * 2;
    let posRange = pointLights[base];
    let colorInt = pointLights[base + 1];
    let toLight = posRange.xyz - in.worldPos;
    let dist = length(toLight);
    if (dist > 0.0) {
      let atten = 1.0 / (1.0 + (dist / max(posRange.w, 1e-6)) * (dist / max(posRange.w, 1e-6)));
      let lightDir = normalize(toLight);
      let NdotL = max(dot(normal, lightDir), 0.0);
      if (NdotL > 0.0) {
        let halfVec = lightDir + viewDir;
        let hLen = length(halfVec);
        let halfDir = select(normal, halfVec / hLen, hLen > 1e-6);
        let NdotH = max(dot(normal, halfDir), 0.0);
        let NdotV = max(dot(normal, viewDir), 0.0);
        let alpha = roughness * roughness;
        let alpha2 = alpha * alpha;
        let denom = (NdotH * NdotH * (alpha2 - 1.0) + 1.0);
        let D = alpha2 / (3.14159 * denom * denom);
        let k = (roughness + 1.0) * (roughness + 1.0) / 8.0;
        let Gv = NdotV / (NdotV * (1.0 - k) + k);
        let Gl = NdotL / (NdotL * (1.0 - k) + k);
        let G = Gv * Gl;
        let F = F0 + (vec3<f32>(1.0) - F0) * pow(1.0 - max(dot(halfDir, viewDir), 0.0), 5.0);
        let kD = (vec3<f32>(1.0) - F) * (1.0 - metallic);
        let spec = (D * G * F) / (4.0 * NdotV * NdotL + 0.001);
        let radiance = colorInt.rgb * atten * colorInt.a;
        light += (kD * albedo / 3.14159 + spec) * radiance * NdotL;
      }
    }
  }

  // spot lights
  for (var i = 0; i < lights.spotCount; i++) {
    let base = i * 4;
    let posRange = spotLights[base];
    let dirInner = spotLights[base + 1];
    let colorInt = spotLights[base + 2];
    let outer = spotLights[base + 3];
    let toLight = posRange.xyz - in.worldPos;
    let dist = length(toLight);
    if (dist > 0.0) {
      let atten = 1.0 / (1.0 + (dist / max(posRange.w, 1e-6)) * (dist / max(posRange.w, 1e-6)));
      let lightDir = normalize(toLight);
      let cosAngle = dot(-lightDir, dirInner.xyz);
      let spotFactor = coneSmoothstep(outer.x, dirInner.w, cosAngle);
      let NdotL = max(dot(normal, lightDir), 0.0);
      if (NdotL > 0.0 && spotFactor > 0.0) {
        let halfVec = lightDir + viewDir;
        let hLen = length(halfVec);
        let halfDir = select(normal, halfVec / hLen, hLen > 1e-6);
        let NdotH = max(dot(normal, halfDir), 0.0);
        let NdotV = max(dot(normal, viewDir), 0.0);
        let alpha = roughness * roughness;
        let alpha2 = alpha * alpha;
        let denom = (NdotH * NdotH * (alpha2 - 1.0) + 1.0);
        let D = alpha2 / (3.14159 * denom * denom);
        let k = (roughness + 1.0) * (roughness + 1.0) / 8.0;
        let Gv = NdotV / (NdotV * (1.0 - k) + k);
        let Gl = NdotL / (NdotL * (1.0 - k) + k);
        let G = Gv * Gl;
        let F = F0 + (vec3<f32>(1.0) - F0) * pow(1.0 - max(dot(halfDir, viewDir), 0.0), 5.0);
        let kD = (vec3<f32>(1.0) - F) * (1.0 - metallic);
        let spec = (D * G * F) / (4.0 * NdotV * NdotL + 0.001);
        let radiance = colorInt.rgb * atten * spotFactor * colorInt.a;
        light += (kD * albedo / 3.14159 + spec) * radiance * NdotL;
      }
    }
  }

  if (material.params.z == 1.0 && (base.a * t.a) < material.params.y) { discard; }
  return vec4<f32>(light + material.emissive.rgb * t.rgb, base.a * t.a);
}

// the sun's view of a surface, for the bounce light map
@vertex
fn vs_rsm(v: VIn) -> VSOut {
  var out: VSOut;
  let model = draw.model * mat4x4<f32>(v.i0, v.i1, v.i2, v.i3);
  let skin = skinMatrix(v);
  let worldPos = model * skin * vec4<f32>(v.pos, 1.0);
  out.pos = frame.lightViewProj * worldPos;
  out.normal = normalOf(model, (skin * vec4<f32>(v.nrm, 0.0)).xyz);
  out.worldPos = worldPos.xyz;
  surface(v, &out);
  return out;
}

struct RsmOut { @location(0) albedo: vec4<f32>, @location(1) normal: vec4<f32> };

// what the sun sees: each surface's albedo and its world normal, turned toward the sun on double-sided faces
@fragment
fn fs_rsm(in: VSOut, @builtin(front_facing) front: bool) -> RsmOut {
  let t = textureSample(matTexture, matSampler, in.uv);
  let m = textureSample(maskTexture, matSampler, in.maskUv);
  let base = draw.color * in.tint;
  if (material.params.z == 1.0 && base.a * t.a * m.a < material.params.y) { discard; }
  var n = normalize(in.normal);
  if (!front) { n = -n; }
  var out: RsmOut;
  out.albedo = vec4<f32>(base.rgb * t.rgb, 1.0);
  out.normal = vec4<f32>(n * 0.5 + 0.5, 1.0);
  return out;
}

// view-space normal facing the camera, packed into 0..1, for the occlusion pass
@fragment
fn fs_prepass(in: VSOut, @builtin(front_facing) front: bool) -> @location(0) vec4<f32> {
  if (material.params.z == 1.0) {
    let t = textureSample(matTexture, matSampler, in.uv);
    let m = textureSample(maskTexture, matSampler, in.maskUv);
    if (draw.color.a * in.tint.a * t.a * m.a < material.params.y) { discard; }
  }
  var n = normalize((frame.view * vec4<f32>(normalize(in.normal), 0.0)).xyz);
  if (!front) { n = -n; }
  return vec4<f32>(n * 0.5 + 0.5, 1.0);
}

@fragment
fn fs_unlit(in: VSOut) -> @location(0) vec4<f32> {
  var t = textureSample(matTexture, matSampler, in.uv);
  t.a *= textureSample(maskTexture, matSampler, in.maskUv).a;
  let base = draw.color * in.tint;
  if (material.params.z == 1.0 && (base.a * t.a) < material.params.y) { discard; }
  return vec4<f32>(base.rgb * t.rgb + material.emissive.rgb * t.rgb, base.a * t.a);
}
`,
  AO_WGSL: `
struct AoUniforms {
  projection: mat4x4<f32>,
  inverse: mat4x4<f32>,
  kernel: array<vec4<f32>, 16>,
  params: vec4<f32>,          // occlusion radius, strength, bias, on
  invView: mat4x4<f32>,
  lightViewProj: mat4x4<f32>,
  invLight: mat4x4<f32>,
  sun: vec4<f32>,             // sun colour times intensity
  bounce: vec4<f32>,          // world radius, radius in light-map uv, strength, on
};
@group(0) @binding(0) var<uniform> ao: AoUniforms;
@group(0) @binding(1) var depthMap: texture_depth_2d;
@group(0) @binding(2) var source: texture_2d<f32>;   // normals for fs_ao, raw indirect light for fs_blur
@group(0) @binding(3) var rsmDepth: texture_depth_2d;
@group(0) @binding(4) var rsmNormal: texture_2d<f32>;
@group(0) @binding(5) var rsmAlbedo: texture_2d<f32>;

@vertex
fn vs_full(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

// view-space position of a pixel at a depth value; framebuffer rows run down, clip y runs up
fn viewAt(pixel: vec2<f32>, size: vec2<f32>, depth: f32) -> vec3<f32> {
  let uv = pixel / size;
  let p = ao.inverse * vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
  return p.xyz / p.w;
}

// the depth at a pixel, clamped to the image
fn depthAt(pixel: vec2<i32>, size: vec2<i32>) -> f32 {
  return textureLoad(depthMap, clamp(pixel, vec2<i32>(0), size - vec2<i32>(1)), 0);
}

@fragment
fn fs_ao(@builtin(position) frag: vec4<f32>) -> @location(0) vec4<f32> {
  let isize = vec2<i32>(textureDimensions(depthMap));
  let size = vec2<f32>(isize);
  let pix = vec2<i32>(frag.xy);
  let depth = depthAt(pix, isize);
  if (depth >= 1.0) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
  let p = viewAt(frag.xy, size, depth);
  let n = normalize(textureLoad(source, pix, 0).xyz * 2.0 - 1.0);
  // sixteen kernel turns tiled over 4x4 pixels, which the 4x4 blur averages away exactly
  let cell = pix & vec2<i32>(3);
  let angle = 6.2831853 * (f32(cell.x) * 0.25 + f32(cell.y) * 0.0625);
  var occlusion = 1.0;
  if (ao.params.w > 0.5) {
    var t = vec3<f32>(cos(angle), sin(angle), 0.0);
    t = t - n * dot(t, n);
    if (dot(t, t) < 1e-4) { t = vec3<f32>(-sin(angle), cos(angle), 0.0) - n * dot(vec3<f32>(-sin(angle), cos(angle), 0.0), n); }
    t = normalize(t);
    let tbn = mat3x3<f32>(t, cross(n, t), n);
    let radius = ao.params.x;
    var occluded = 0.0;
    for (var i = 0; i < 16; i++) {
      let s = p + tbn * ao.kernel[i].xyz * radius;
      let clip = ao.projection * vec4<f32>(s, 1.0);
      let ndc = clip.xy / clip.w;
      let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
      if (any(uv < vec2<f32>(0.0)) || any(uv > vec2<f32>(1.0))) { continue; }
      let spix = vec2<i32>(uv * size);
      let sceneZ = viewAt(vec2<f32>(spix) + 0.5, size, depthAt(spix, isize)).z;
      // only geometry within the radius occludes, so a far wall never darkens a near edge
      let range = clamp(2.0 - abs(p.z - sceneZ) / radius, 0.0, 1.0);
      occluded += select(0.0, 1.0, sceneZ >= s.z + ao.params.z * (1.0 + abs(p.z) * 0.05)) * range;
    }
    occlusion = pow(clamp(1.0 - occluded / 16.0, 0.0, 1.0), ao.params.y);
  }
  var bounce = vec3<f32>(0.0);
  if (ao.bounce.w > 0.5) {
    // one bounce of sunlight: every sunlit texel near this point in the light's map is a small diffuse emitter
    let x = (ao.invView * vec4<f32>(p, 1.0)).xyz;
    let nw = normalize((ao.invView * vec4<f32>(n, 0.0)).xyz);
    let lc = ao.lightViewProj * vec4<f32>(x, 1.0);
    let c = vec2<f32>(lc.x / lc.w * 0.5 + 0.5, 0.5 - lc.y / lc.w * 0.5);
    let edge = min(min(c.x, 1.0 - c.x), min(c.y, 1.0 - c.y));
    if (edge > 0.0) {
      let rsize = vec2<i32>(textureDimensions(rsmDepth));
      // the rings shift per pixel too, a permutation of the same 4x4 tile, so the blur averages them away
      let jitter = fract(f32(cell.x * 4 + cell.y) * 0.4375);
      for (var i = 0; i < 16; i++) {
        // a spiral, denser near the centre where 1 / d^2 matters most; each sample stands for its ring's area
        let xi = (f32(i) + jitter + 0.03125) / 16.0;
        let a = f32(i) * 2.399963 + angle;
        let uv = c + vec2<f32>(cos(a), sin(a)) * xi * ao.bounce.y;
        if (any(uv < vec2<f32>(0.0)) || any(uv >= vec2<f32>(1.0))) { continue; }
        let q = vec2<i32>(uv * vec2<f32>(rsize));
        let dp = textureLoad(rsmDepth, q, 0);
        if (dp >= 1.0) { continue; }
        let wp = ao.invLight * vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, dp, 1.0);
        let v = x - wp.xyz / wp.w;
        let d2 = dot(v, v);
        let d = sqrt(max(d2, 1e-8));
        let np = normalize(textureLoad(rsmNormal, q, 0).xyz * 2.0 - 1.0);
        let emit = max(dot(np, v) / d, 0.0);
        let receive = max(dot(nw, -v) / d, 0.0);
        let area = 6.2831853 * xi * ao.bounce.x * ao.bounce.x / 16.0;
        bounce += textureLoad(rsmAlbedo, q, 0).rgb * (area * emit * receive / (3.14159 * max(d2, 0.04)));
      }
      bounce *= ao.sun.rgb * ao.bounce.z * smoothstep(0.0, 0.1, edge);
    }
  }
  // bounce irradiance is stored at a quarter so an 8-bit target holds up to four times the sun's own
  return vec4<f32>(min(bounce * 0.25, vec3<f32>(1.0)), occlusion);
}

@fragment
fn fs_blur(@builtin(position) frag: vec4<f32>) -> @location(0) vec4<f32> {
  // a 4x4 blur that matches the kernel tiling, weighted against crossing depth edges; bounce and occlusion blur together
  let isize = vec2<i32>(textureDimensions(depthMap));
  let size = vec2<f32>(isize);
  let pix = vec2<i32>(frag.xy);
  let centre = viewAt(frag.xy, size, depthAt(pix, isize)).z;
  var sum = vec4<f32>(0.0);
  var weight = 0.0;
  for (var x = -2; x < 2; x++) {
    for (var y = -2; y < 2; y++) {
      let q = clamp(pix + vec2<i32>(x, y), vec2<i32>(0), isize - vec2<i32>(1));
      let z = viewAt(vec2<f32>(q) + 0.5, size, textureLoad(depthMap, q, 0)).z;
      // tolerance grows with distance, so a slanted plane blurs evenly while a step to another surface barely counts
      let d = (z - centre) / (0.02 + 0.05 * abs(centre));
      let w = 1.0 / (1.0 + d * d);
      sum += textureLoad(source, q, 0) * w;
      weight += w;
    }
  }
  return sum / max(weight, 1e-6);
}
`,
  EFFECT_PREFIX: `
struct EffectParams { values: vec4<f32>, texel: vec2<f32>, flip: f32, pad: f32 };
@group(0) @binding(0) var<uniform> params: EffectParams;
@group(0) @binding(1) var sourceSampler: sampler;
@group(0) @binding(2) var source: texture_2d<f32>;
@group(0) @binding(3) var input0: texture_2d<f32>;
@group(0) @binding(4) var input1: texture_2d<f32>;
@group(0) @binding(5) var data: texture_2d<f32>;
struct EffectOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };

@vertex
fn vs_effect(@builtin(vertex_index) i: u32) -> EffectOut {
  var out: EffectOut;
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  out.uv = p;
  out.pos = vec4<f32>(p.x * 2.0 - 1.0, (p.y * 2.0 - 1.0) * params.flip, 0.0, 1.0);
  return out;
}
`,
  EFFECT_SUFFIX: `
@fragment
fn fs_effect(in: EffectOut) -> @location(0) vec4<f32> {
  return effect(in.uv);
}
`,
};