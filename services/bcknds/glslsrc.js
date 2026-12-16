// glslsrc is the shader source for the WebGL2 backend: GLSL ES 3.00
// owns shader source text only

// CONTRACT: SHADERS -> { vsSource, fsSource, shadowVsSource, shadowFsSource, prepassFsSource, rsmFsSource, aoFsSource,
//   aoBlurFsSource, effectVsSource, effectFsPrefix, effectFsSuffix }

// INVARIANTS
// SHADERS is plain source text: nothing here compiles, binds or reads state; the WebGL2 backend compiles it
// every program is GLSL ES 3.00 (#version 300 es) and declares its own precision
// an effect is effectFsPrefix + the effect's glsl body + effectFsSuffix, drawn by effectVsSource
// an effect reads uSource and up to two more textures, uInput0 and uInput1; an input not given reads uSource
// uData holds the run's data, four floats a texel in one row, read with texelFetch(uData, ivec2(i, 0), 0)

export const SHADERS = {
  vsSource: `#version 300 es
  precision highp float;
  precision highp int;
  layout(location = 0) in vec3 aPosition;
  layout(location = 1) in vec3 aNormal;
  layout(location = 2) in vec2 aUv;
  layout(location = 3) in vec4 aInst0;
  layout(location = 4) in vec4 aInst1;
  layout(location = 5) in vec4 aInst2;
  layout(location = 6) in vec4 aInst3;
  layout(location = 7) in vec4 aTint;
  layout(location = 8) in vec4 aUvRect;
  layout(location = 9) in vec4 aMaskRect;
  layout(location = 10) in vec4 aJoints;
  layout(location = 11) in vec4 aWeights;
  uniform mat4 uProjection;
  uniform mat4 uView;
  uniform mat4 uModel;
  uniform int uMode;
  uniform int uSkinned;
  uniform highp sampler2D uJoints;
  out vec3 vNormal;
  out vec2 vUv;
  out vec3 vPosition;
  out vec4 vTint;
  out vec2 vMaskUv;
  mat4 jointMatrix(float j) {
    int base = int(j) * 4;
    return mat4(texelFetch(uJoints, ivec2(base, 0), 0), texelFetch(uJoints, ivec2(base + 1, 0), 0),
                texelFetch(uJoints, ivec2(base + 2, 0), 0), texelFetch(uJoints, ivec2(base + 3, 0), 0));
  }
  void main() {
    mat4 model = uModel * mat4(aInst0, aInst1, aInst2, aInst3);
    vec4 local = vec4(aPosition, 1.0);
    vec3 nrm = aNormal;
    if (uSkinned == 1) {
      mat4 skin = aWeights.x * jointMatrix(aJoints.x) + aWeights.y * jointMatrix(aJoints.y)
                + aWeights.z * jointMatrix(aJoints.z) + aWeights.w * jointMatrix(aJoints.w);
      local = skin * local;
      nrm = mat3(skin) * nrm;
    }
    vec4 worldPos = model * local;
    if (uMode == 4) {
      vec4 center = uView * model * vec4(0.0, 0.0, 0.0, 1.0);
      vec4 viewPos = center + vec4(local.x * length(model[0].xyz), local.y * length(model[1].xyz), 0.0, 0.0);
      gl_Position = uProjection * viewPos;
      worldPos = model * vec4(0.0, 0.0, 0.0, 1.0);
      vNormal = -transpose(mat3(uView))[2];
    } else {
      mat4 viewMat = uView;
      if (uMode == 3) viewMat[3] = vec4(0.0, 0.0, 0.0, 1.0);
      gl_Position = uProjection * viewMat * worldPos;
      if (uMode == 3) gl_Position.z = gl_Position.w;
      mat3 m = mat3(model);
      vNormal = mat3(cross(m[1], m[2]), cross(m[2], m[0]), cross(m[0], m[1])) * nrm * sign(dot(m[0], cross(m[1], m[2])));
    }
    vUv = aUvRect.xy + aUv * aUvRect.zw;
    vMaskUv = aMaskRect.xy + aUv * aMaskRect.zw;
    vTint = aTint;
    vPosition = worldPos.xyz;
  }`,
  fsSource: `#version 300 es
  precision highp float;
  precision highp int;
  precision mediump sampler2DShadow;
  in vec3 vNormal;
  in vec2 vUv;
  in vec3 vPosition;
  in vec4 vTint;
  in vec2 vMaskUv;
  uniform sampler2D uMask;
  uniform sampler2D uAO;      // bounce light / 4 in rgb, occlusion in alpha; 1x1 (0, 0, 0, 1) when both are off
  uniform vec2 uScreenTexel;   // 1 / the size of the surface being drawn
  uniform vec4 uColor;
  uniform vec3 uEmissive;
  uniform sampler2D uTexture;
  uniform int uAlphaMode;
  uniform float uAlphaCutoff;
  uniform vec4 uAmbient;
  uniform vec4 uDirDir;
  uniform vec4 uDirColor;
  uniform int uPointCount;
  uniform vec4 uPointPosRange[16];
  uniform vec4 uPointColorInt[16];
  uniform int uSpotCount;
  uniform vec4 uSpotPosRange[16];
  uniform vec4 uSpotDirInner[16];
  uniform vec4 uSpotColorInt[16];
  uniform vec4 uSpotOuter[16];
  uniform int uMode;
  uniform float uMetallic;
  uniform float uRoughness;
  uniform vec3 uCameraPos;
  uniform mat4 uLightViewProj;
  uniform sampler2DShadow uShadowMap;
  uniform int uHasShadow;
  uniform int uReceiveShadow;
  out vec4 fragColor;
  void main() {
    vec4 tex = texture(uTexture, vUv);
    tex.a *= texture(uMask, vMaskUv).a;
    vec4 base = uColor * vTint;
    if (uAlphaMode == 1 && (base.a * tex.a) < uAlphaCutoff) discard;
    if (uMode != 0) {
      fragColor = vec4(base.rgb * tex.rgb + uEmissive * tex.rgb, base.a * tex.a);
    } else {
      vec3 normal = normalize(vNormal);
      vec3 light = vec3(0.0);
      float shadowFactor = 1.0;
      if (uHasShadow == 1 && uReceiveShadow == 1 && uMode == 0) {
        // texel size in metres and depth per metre, read off the orthographic light matrix
        float shadowRes = float(textureSize(uShadowMap, 0).x);
        float texelWorld = 2.0 / (length(vec3(uLightViewProj[0][0], uLightViewProj[1][0], uLightViewProj[2][0])) * shadowRes);
        float depthPerMetre = 0.5 * length(vec3(uLightViewProj[0][2], uLightViewProj[1][2], uLightViewProj[2][2]));
        float facing = clamp(dot(normal, -uDirDir.xyz), 0.0, 1.0);
        vec3 offsetPos = vPosition + normal * texelWorld * (0.5 + 1.5 * (1.0 - facing));
        vec4 lclip = uLightViewProj * vec4(offsetPos, 1.0);
        vec3 ndc = lclip.xyz / lclip.w;
        vec3 scoord = ndc * 0.5 + 0.5;
        if (scoord.x >= 0.0 && scoord.x <= 1.0 && scoord.y >= 0.0 && scoord.y <= 1.0 && scoord.z >= 0.0 && scoord.z <= 1.0) {
          // slope-scaled: across the 3x3 taps depth changes by tan(angle) per texel, so grazing light needs more
          float slope = min(sqrt(max(1.0 - facing * facing, 0.0)) / max(facing, 0.05), 8.0);
          float bias = texelWorld * depthPerMetre * (1.0 + 1.5 * slope);
          float shadow = 0.0;
          vec2 ts = 1.0 / vec2(shadowRes);
          for (int x = -1; x <= 1; x++) {
            for (int y = -1; y <= 1; y++) {
              shadow += texture(uShadowMap, vec3(scoord.xy + vec2(float(x), float(y)) * ts, scoord.z - bias));
            }
          }
          shadow /= 9.0;
          // fade out over the outer tenth of the box, so the end of shadow coverage is a falloff, not a cut
          float edge = min(min(scoord.x, 1.0 - scoord.x), min(scoord.y, 1.0 - scoord.y));
          shadowFactor = mix(1.0, shadow, smoothstep(0.0, 0.1, edge));
        }
      }
      vec3 albedo = base.rgb * tex.rgb;
      vec3 viewDirLen = uCameraPos - vPosition;
      float vLen = length(viewDirLen);
      vec3 viewDir = vLen > 1e-6 ? viewDirLen / vLen : normal;
      vec3 F0 = mix(vec3(0.04), albedo, uMetallic);
      vec3 lightDir = -uDirDir.xyz;
      float NdotL = max(dot(normal, lightDir), 0.0);
      if (NdotL > 0.0) {
        vec3 halfVec = lightDir + viewDir;
        float hLen = length(halfVec);
        vec3 halfDir = hLen > 1e-6 ? halfVec / hLen : normal;
        float NdotH = max(dot(normal, halfDir), 0.0);
        float NdotV = max(dot(normal, viewDir), 0.0);
        float rough = max(uRoughness, 0.04);
        float alpha = rough * rough;
        float alpha2 = alpha * alpha;
        float denom = (NdotH * NdotH * (alpha2 - 1.0) + 1.0);
        float D = alpha2 / (3.14159 * denom * denom);
        float k = (rough + 1.0) * (rough + 1.0) / 8.0;
        float Gv = NdotV / (NdotV * (1.0 - k) + k);
        float Gl = NdotL / (NdotL * (1.0 - k) + k);
        float G = Gv * Gl;
        vec3 F = F0 + (vec3(1.0) - F0) * pow(1.0 - max(dot(halfDir, viewDir), 0.0), 5.0);
        vec3 kD = (vec3(1.0) - F) * (1.0 - uMetallic);
        vec3 spec = (D * G * F) / (4.0 * NdotV * NdotL + 0.001);
        vec3 radiance = uDirColor.rgb * uDirDir.a * shadowFactor;
        light += (kD * albedo / 3.14159 + spec) * radiance * NdotL;
      }
      // hemispheric ambient: full on up-facing surfaces, 0.8 on walls, 0.6 underneath, and the bright sky around
      // the sun lifts faces turned toward it, so two surfaces in shadow still read apart
      float skyward = mix(0.6, 1.0, normal.y * 0.5 + 0.5);
      float sunward = dot(normal, -uDirDir.xyz) * 0.5 + 0.5;
      vec3 ambient = uAmbient.rgb * uAmbient.a * skyward + uDirColor.rgb * uDirDir.a * 0.18 * sunward * sunward;
      // indirect light: sky ambient plus one sun bounce, both darkened by occlusion; never the sun itself
      vec4 indirect = texture(uAO, gl_FragCoord.xy * uScreenTexel);
      light += (1.0 - uMetallic) * albedo * (ambient + indirect.rgb * (4.0 / 3.14159)) * indirect.a;
      for (int i = 0; i < uPointCount; i++) {
        vec3 toLight = uPointPosRange[i].xyz - vPosition;
        float dist = length(toLight);
        if (dist > 0.0) {
          float atten = 1.0 / (1.0 + (dist / max(uPointPosRange[i].w, 1e-6)) * (dist / max(uPointPosRange[i].w, 1e-6)));
          vec3 lightDir = normalize(toLight);
          float NdotL = max(dot(normal, lightDir), 0.0);
          if (NdotL > 0.0) {
            vec3 halfVec = lightDir + viewDir;
            float hLen = length(halfVec);
            vec3 halfDir = hLen > 1e-6 ? halfVec / hLen : normal;
            float NdotH = max(dot(normal, halfDir), 0.0);
            float NdotV = max(dot(normal, viewDir), 0.0);
            float rough = max(uRoughness, 0.04);
            float alpha = rough * rough;
            float alpha2 = alpha * alpha;
            float denom = (NdotH * NdotH * (alpha2 - 1.0) + 1.0);
            float D = alpha2 / (3.14159 * denom * denom);
            float k = (rough + 1.0) * (rough + 1.0) / 8.0;
            float Gv = NdotV / (NdotV * (1.0 - k) + k);
            float Gl = NdotL / (NdotL * (1.0 - k) + k);
            float G = Gv * Gl;
            vec3 F = F0 + (vec3(1.0) - F0) * pow(1.0 - max(dot(halfDir, viewDir), 0.0), 5.0);
            vec3 kD = (vec3(1.0) - F) * (1.0 - uMetallic);
            vec3 spec = (D * G * F) / (4.0 * NdotV * NdotL + 0.001);
            vec3 radiance = uPointColorInt[i].rgb * atten * uPointColorInt[i].a;
            light += (kD * albedo / 3.14159 + spec) * radiance * NdotL;
          }
        }
      }
      for (int i = 0; i < uSpotCount; i++) {
        vec3 toLight = uSpotPosRange[i].xyz - vPosition;
        float dist = length(toLight);
        if (dist > 0.0) {
          float atten = 1.0 / (1.0 + (dist / max(uSpotPosRange[i].w, 1e-6)) * (dist / max(uSpotPosRange[i].w, 1e-6)));
          vec3 lightDir = normalize(toLight);
          float cosAngle = dot(-lightDir, uSpotDirInner[i].xyz);
          float spotFactor = smoothstep(uSpotOuter[i].x, uSpotDirInner[i].w, cosAngle);
          float NdotL = max(dot(normal, lightDir), 0.0);
          if (NdotL > 0.0 && spotFactor > 0.0) {
            vec3 halfVec = lightDir + viewDir;
            float hLen = length(halfVec);
            vec3 halfDir = hLen > 1e-6 ? halfVec / hLen : normal;
            float NdotH = max(dot(normal, halfDir), 0.0);
            float NdotV = max(dot(normal, viewDir), 0.0);
            float rough = max(uRoughness, 0.04);
            float alpha = rough * rough;
            float alpha2 = alpha * alpha;
            float denom = (NdotH * NdotH * (alpha2 - 1.0) + 1.0);
            float D = alpha2 / (3.14159 * denom * denom);
            float k = (rough + 1.0) * (rough + 1.0) / 8.0;
            float Gv = NdotV / (NdotV * (1.0 - k) + k);
            float Gl = NdotL / (NdotL * (1.0 - k) + k);
            float G = Gv * Gl;
            vec3 F = F0 + (vec3(1.0) - F0) * pow(1.0 - max(dot(halfDir, viewDir), 0.0), 5.0);
            vec3 kD = (vec3(1.0) - F) * (1.0 - uMetallic);
            vec3 spec = (D * G * F) / (4.0 * NdotV * NdotL + 0.001);
            vec3 radiance = uSpotColorInt[i].rgb * atten * spotFactor * uSpotColorInt[i].a;
            light += (kD * albedo / 3.14159 + spec) * radiance * NdotL;
          }
        }
      }
      fragColor = vec4(light + uEmissive * tex.rgb, base.a * tex.a);
    }
  }`,
  shadowVsSource: `#version 300 es
  precision highp float;
  precision highp int;
  layout(location = 0) in vec3 aPosition;
  layout(location = 2) in vec2 aUv;
  layout(location = 3) in vec4 aInst0;
  layout(location = 4) in vec4 aInst1;
  layout(location = 5) in vec4 aInst2;
  layout(location = 6) in vec4 aInst3;
  layout(location = 7) in vec4 aTint;
  layout(location = 8) in vec4 aUvRect;
  layout(location = 9) in vec4 aMaskRect;
  layout(location = 10) in vec4 aJoints;
  layout(location = 11) in vec4 aWeights;
  uniform mat4 uLightViewProj;
  uniform mat4 uModel;
  uniform int uSkinned;
  uniform highp sampler2D uJoints;
  out vec2 vUv;
  out vec2 vMaskUv;
  out float vAlpha;
  mat4 jointMatrix(float j) {
    int base = int(j) * 4;
    return mat4(texelFetch(uJoints, ivec2(base, 0), 0), texelFetch(uJoints, ivec2(base + 1, 0), 0),
                texelFetch(uJoints, ivec2(base + 2, 0), 0), texelFetch(uJoints, ivec2(base + 3, 0), 0));
  }
  void main() {
    vec4 local = vec4(aPosition, 1.0);
    if (uSkinned == 1) {
      local = (aWeights.x * jointMatrix(aJoints.x) + aWeights.y * jointMatrix(aJoints.y)
                + aWeights.z * jointMatrix(aJoints.z) + aWeights.w * jointMatrix(aJoints.w)) * local;
    }
    vUv = aUvRect.xy + aUv * aUvRect.zw;
    vMaskUv = aMaskRect.xy + aUv * aMaskRect.zw;
    vAlpha = aTint.a;
    gl_Position = uLightViewProj * uModel * mat4(aInst0, aInst1, aInst2, aInst3) * local;
  }`,
  shadowFsSource: `#version 300 es
  precision mediump float;
  precision highp int;
  uniform sampler2D uTexture;
  uniform sampler2D uMask;
  uniform vec4 uColor;
  uniform int uAlphaMode;
  uniform float uAlphaCutoff;
  in vec2 vUv;
  in vec2 vMaskUv;
  in float vAlpha;
  void main() {
    if (uAlphaMode == 1) {
      vec4 t = texture(uTexture, vUv);
      if (t.a * texture(uMask, vMaskUv).a * uColor.a * vAlpha < uAlphaCutoff) discard;
    }
  }`,
  prepassFsSource: `#version 300 es
  precision highp float;
  precision highp int;
  in vec3 vNormal;
  in vec2 vUv;
  in vec3 vPosition;
  in vec4 vTint;
  in vec2 vMaskUv;
  uniform mat4 uView;
  uniform sampler2D uTexture;
  uniform sampler2D uMask;
  uniform vec4 uColor;
  uniform int uAlphaMode;
  uniform float uAlphaCutoff;
  out vec4 fragColor;
  void main() {
    if (uAlphaMode == 1) {
      float a = texture(uTexture, vUv).a * texture(uMask, vMaskUv).a * uColor.a * vTint.a;
      if (a < uAlphaCutoff) discard;
    }
    // view-space normal facing the camera, packed into 0..1
    vec3 n = normalize(mat3(uView) * vNormal);
    if (!gl_FrontFacing) n = -n;
    fragColor = vec4(n * 0.5 + 0.5, 1.0);
  }`,
  rsmFsSource: `#version 300 es
  precision highp float;
  precision highp int;
  in vec3 vNormal;
  in vec2 vUv;
  in vec3 vPosition;
  in vec4 vTint;
  in vec2 vMaskUv;
  uniform sampler2D uTexture;
  uniform sampler2D uMask;
  uniform vec4 uColor;
  uniform int uAlphaMode;
  uniform float uAlphaCutoff;
  layout(location = 0) out vec4 outAlbedo;
  layout(location = 1) out vec4 outNormal;
  void main() {
    // what the sun sees: each surface's albedo and its world normal, turned toward the sun on double-sided faces
    vec4 t = texture(uTexture, vUv);
    vec4 base = uColor * vTint;
    if (uAlphaMode == 1 && base.a * t.a * texture(uMask, vMaskUv).a < uAlphaCutoff) discard;
    vec3 n = normalize(vNormal);
    if (!gl_FrontFacing) n = -n;
    outAlbedo = vec4(base.rgb * t.rgb, 1.0);
    outNormal = vec4(n * 0.5 + 0.5, 1.0);
  }`,
  aoFsSource: `#version 300 es
  precision highp float;
  in vec2 vUv;
  uniform sampler2D uDepth;
  uniform sampler2D uNormals;
  uniform mat4 uProjection;
  uniform mat4 uInvProjection;
  uniform mat4 uInvView;
  uniform vec3 uKernel[16];
  uniform vec4 uAOParams;   // radius, strength, bias, on
  uniform sampler2D uRsmAlbedo;
  uniform sampler2D uRsmNormal;
  uniform sampler2D uRsmDepth;
  uniform mat4 uLightViewProj;
  uniform mat4 uInvLightViewProj;
  uniform vec4 uSun;        // sun colour times intensity
  uniform vec4 uBounce;     // world radius, radius in light-map uv, strength, on
  out vec4 fragColor;
  // view-space position of a screen uv at a depth buffer value
  vec3 viewAt(vec2 uv, float depth) {
    vec4 p = uInvProjection * vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
    return p.xyz / p.w;
  }
  void main() {
    float depth = texture(uDepth, vUv).r;
    if (depth >= 1.0) { fragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
    vec3 p = viewAt(vUv, depth);
    vec3 n = normalize(texture(uNormals, vUv).xyz * 2.0 - 1.0);
    // sixteen kernel turns tiled over 4x4 pixels, which the 4x4 blur averages away exactly
    ivec2 cell = ivec2(gl_FragCoord.xy) & 3;
    float angle = 6.2831853 * (float(cell.x) * 0.25 + float(cell.y) * 0.0625);
    float ao = 1.0;
    if (uAOParams.w > 0.5) {
      vec3 t = vec3(cos(angle), sin(angle), 0.0);
      t = t - n * dot(t, n);
      if (dot(t, t) < 1e-4) { vec3 r = vec3(-sin(angle), cos(angle), 0.0); t = r - n * dot(r, n); }
      t = normalize(t);
      mat3 tbn = mat3(t, cross(n, t), n);
      float radius = uAOParams.x;
      float occluded = 0.0;
      for (int i = 0; i < 16; i++) {
        vec3 s = p + tbn * uKernel[i] * radius;
        vec4 clip = uProjection * vec4(s, 1.0);
        vec2 uv = clip.xy / clip.w * 0.5 + 0.5;
        if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) continue;
        float sceneZ = viewAt(uv, texture(uDepth, uv).r).z;
        // only geometry within the radius occludes, so a far wall never darkens a near edge
        float range = clamp(2.0 - abs(p.z - sceneZ) / radius, 0.0, 1.0);
        occluded += (sceneZ >= s.z + uAOParams.z * (1.0 + abs(p.z) * 0.05) ? 1.0 : 0.0) * range;
      }
      ao = pow(clamp(1.0 - occluded / 16.0, 0.0, 1.0), uAOParams.y);
    }
    vec3 bounce = vec3(0.0);
    if (uBounce.w > 0.5) {
      // one bounce of sunlight: every sunlit texel near this point in the light's map is a small diffuse emitter
      vec3 x = (uInvView * vec4(p, 1.0)).xyz;
      vec3 nw = normalize(mat3(uInvView) * n);
      vec4 lc = uLightViewProj * vec4(x, 1.0);
      vec2 c = lc.xy / lc.w * 0.5 + 0.5;
      float edge = min(min(c.x, 1.0 - c.x), min(c.y, 1.0 - c.y));
      if (edge > 0.0) {
        // the rings shift per pixel too, a permutation of the same 4x4 tile, so the blur averages them away
        float jitter = fract(float(cell.x * 4 + cell.y) * 0.4375);
        for (int i = 0; i < 16; i++) {
          // a spiral, denser near the centre where 1 / d^2 matters most; each sample stands for its ring's area
          float xi = (float(i) + jitter + 0.03125) / 16.0;
          float a = float(i) * 2.399963 + angle;
          vec2 uv = c + vec2(cos(a), sin(a)) * xi * uBounce.y;
          if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) continue;
          float dp = texture(uRsmDepth, uv).r;
          if (dp >= 1.0) continue;
          vec4 wp = uInvLightViewProj * vec4(uv * 2.0 - 1.0, dp * 2.0 - 1.0, 1.0);
          vec3 v = x - wp.xyz / wp.w;
          float d2 = dot(v, v);
          float d = sqrt(max(d2, 1e-8));
          vec3 np = normalize(texture(uRsmNormal, uv).xyz * 2.0 - 1.0);
          float emit = max(dot(np, v) / d, 0.0);
          float receive = max(dot(nw, -v) / d, 0.0);
          float area = 6.2831853 * xi * uBounce.x * uBounce.x / 16.0;
          bounce += texture(uRsmAlbedo, uv).rgb * (area * emit * receive / (3.14159 * max(d2, 0.04)));
        }
        bounce *= uSun.rgb * uBounce.z * smoothstep(0.0, 0.1, edge);
      }
    }
    // bounce irradiance is stored at a quarter so an 8-bit target holds up to four times the sun's own
    fragColor = vec4(min(bounce * 0.25, vec3(1.0)), ao);
  }`,
  aoBlurFsSource: `#version 300 es
  precision highp float;
  in vec2 vUv;
  uniform sampler2D uSource;
  uniform sampler2D uDepth;
  uniform mat4 uInvProjection;
  out vec4 fragColor;
  // view depth at a pixel, clamped to the image
  float viewZ(ivec2 q, ivec2 size) {
    q = clamp(q, ivec2(0), size - 1);
    vec2 uv = (vec2(q) + 0.5) / vec2(size);
    vec4 p = uInvProjection * vec4(uv * 2.0 - 1.0, texelFetch(uDepth, q, 0).r * 2.0 - 1.0, 1.0);
    return p.z / p.w;
  }
  void main() {
    // a 4x4 blur that matches the kernel tiling, weighted against crossing depth edges; bounce and occlusion blur together
    ivec2 size = textureSize(uDepth, 0);
    ivec2 pix = ivec2(gl_FragCoord.xy);
    float centre = viewZ(pix, size);
    vec4 sum = vec4(0.0);
    float weight = 0.0;
    for (int x = -2; x < 2; x++) {
      for (int y = -2; y < 2; y++) {
        ivec2 q = pix + ivec2(x, y);
        // tolerance grows with distance, so a slanted plane blurs evenly while a step to another surface barely counts
        float d = (viewZ(q, size) - centre) / (0.02 + 0.05 * abs(centre));
        float w = 1.0 / (1.0 + d * d);
        sum += texelFetch(uSource, clamp(q, ivec2(0), size - 1), 0) * w;
        weight += w;
      }
    }
    fragColor = sum / max(weight, 1e-6);
  }`,
  effectVsSource: `#version 300 es
  out vec2 vUv;
  void main() {
    vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
    vUv = p;
    gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
  }`,
  effectFsPrefix: `#version 300 es
  precision highp float;
  in vec2 vUv;
  uniform sampler2D uSource;
  uniform sampler2D uInput0;
  uniform sampler2D uInput1;
  uniform highp sampler2D uData;
  uniform vec4 uParams;
  uniform vec2 uTexel;
  out vec4 fragColor;
  `,
  effectFsSuffix: `
  void main() { fragColor = effect(vUv); }`,
};