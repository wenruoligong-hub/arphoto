import { dyno } from '@sparkjsdev/spark'
import { Vector2, Vector3, Vector4 } from 'three'

// Longest axis of a Gaussian at most this many times its middle axis, and this share of its distance.
const STREAK_RATIO = 2.5
const STREAK_REACH = .012
// Stretch allowed along the original camera ray, where depth was guessed rather than seen.
const RAY_RATIO = 1.3
// Thin, level Gaussians are floor or water. Walking in shows them at a grazing angle from above, so
// their stretch along the ground is kept, and the photo's lower edge fades out farther down for them.
const GROUND_NORMAL = .8, GROUND_THIN = .4, GROUND_RATIO = 8, GROUND_REACH = .05, GROUND_EDGE = .8

// Coordinates are measured from the centre of the source photo; .5 is its actual border.
// The frame seen from the phone fades out this much later than the photo's own, so it only takes the
// guessed splats that stick out past it and keeps the parts of far objects the photo framed.
const PLACED_FRAME = .88
// Shares of the side and lower border distances used for the fade; below 1 the fade starts later.
const SIDE_EDGE = .92, LOWER_EDGE = .9
export const PHOTO_EDGE = { start: .35, end: .5, grainSize: .00165 }
export const CAMERA_BLEND = { floor: .012, ramp: .09, solid: .94 }

export class SplatEffects {
  private readonly reveal = dyno.dynoFloat(1)
  private readonly focus = dyno.dynoVec3(new Vector3())
  private readonly hand = dyno.dynoVec3(new Vector3())
  private readonly radius = dyno.dynoFloat(1)
  private readonly strength = dyno.dynoFloat(0)
  private readonly visibility = dyno.dynoFloat(1)
  private readonly fieldTime = dyno.dynoFloat(0)
  private readonly edge = dyno.dynoFloat(0)
  private readonly compact = dyno.dynoFloat(.60)
  private readonly framing = dyno.dynoVec2(new Vector2())
  private readonly borderPadding = dyno.dynoFloat(0)
  private readonly grain = dyno.dynoFloat(0)
  // Phone camera at placement in the splats' own coordinates (xyz) and the focus depth (w); w = 0 when unset.
  private readonly placed = dyno.dynoVec4(new Vector4())
  // Share of the edge band given up while walking in: the band starts that much closer to the border.
  private readonly tight = dyno.dynoFloat(0)
  get fieldStrength() { return this.strength.value }
  /** Current reveal, splat-in wave, focus and photo framing, for renderers other than Spark. */
  get state() {
    return { reveal:this.reveal.value, grain:this.grain.value, focus:this.focus.value,
      framing:this.framing.value, borderPadding:this.borderPadding.value, visibility:this.visibility.value }
  }
  readonly modifier = new dyno.Dyno({
    inTypes: { gsplat: dyno.Gsplat, reveal: 'float', focus: 'vec3', hand: 'vec3',
      radius: 'float', strength: 'float', visibility: 'float', fieldTime: 'float', edge: 'float', compact: 'float', framing: 'vec2', borderPadding:'float', grain:'float', placed:'vec4', tight:'float' },
    outTypes: { gsplat: dyno.Gsplat },
    inputs: { reveal: this.reveal, focus: this.focus, hand: this.hand,
      radius: this.radius, strength: this.strength, visibility: this.visibility, fieldTime: this.fieldTime, edge: this.edge, compact: this.compact, framing:this.framing, borderPadding:this.borderPadding, grain:this.grain, placed:this.placed, tight:this.tight },
    globals: () => [`
      float spatialRandom(uint n) {
        n ^= n >> 16u;
        n *= 0x7feb352du;
        n ^= n >> 15u;
        n *= 0x846ca68bu;
        n ^= n >> 16u;
        return float(n & 16777215u) / 16777215.0;
      }
    `],
    statements: ({ inputs, outputs }) => dyno.unindentLines(`
      ${outputs.gsplat} = ${inputs.gsplat};
      if (${inputs.reveal} < 0.9999 && ${inputs.grain} > 0.0) {
        // Splat in grain by grain: a ragged wave spreads out from the landing point, and each Gaussian
        // pops from a speck to full size where it already belongs, so the depth order stays valid.
        uint seed = uint(${inputs.gsplat}.index);
        float wave = smoothstep(0.0, 1.0, length(${inputs.gsplat}.center - ${inputs.focus}) / ${inputs.grain});
        float appear = 0.82 * (0.58 * wave + 0.42 * spatialRandom(seed + 53u));
        float grow = clamp((${inputs.reveal} - appear) / 0.12, 0.0, 1.0);
        if (grow <= 0.0) {
          ${outputs.gsplat}.rgba.a = 0.0;
          ${outputs.gsplat}.scales = vec3(0.0);
        } else {
          grow = 1.0 - pow(1.0 - grow, 3.0);
          ${outputs.gsplat}.scales *= mix(0.12, 1.0, grow);
          ${outputs.gsplat}.rgba.a *= grow;
        }
      } else if (${inputs.reveal} < 0.9999) {
        uint seed = uint(${inputs.gsplat}.index);
        float delay = 0.23 * spatialRandom(seed);
        float progress = smoothstep(delay, 1.0, ${inputs.reveal});
        vec3 away = ${inputs.gsplat}.center - ${inputs.focus};
        vec3 randomOffset = vec3(spatialRandom(seed+101u), spatialRandom(seed+157u),
          spatialRandom(seed+197u)) - 0.5;
        float noise = sin(3.14159265 * progress);
        ${outputs.gsplat}.center = ${inputs.focus} + away * mix(${inputs.compact}, 1.0, progress)
          + randomOffset * min(length(away)*0.15, 2.0) * noise;
        ${outputs.gsplat}.scales *= mix(0.54, 1.0, progress);
        ${outputs.gsplat}.rgba.a *= mix(0.47, 1.0, progress);
      }
      if (${inputs.strength} > 0.00001) {
        vec3 delta = ${outputs.gsplat}.center - ${inputs.hand};
        float d = length(delta);
        float falloff = 1.0 - smoothstep(0.0, ${inputs.radius}, d);
        float wave = 0.92 + 0.08 * cos(d * 9.0 / ${inputs.radius} - 4.5 * ${inputs.fieldTime});
        ${outputs.gsplat}.center += delta / max(d, 0.001) * ${inputs.strength}
          * falloff * falloff * wave;
      }
      if (${inputs.edge} > 0.0) {
        float edgeDistance = length((${inputs.gsplat}.center - ${inputs.focus}).xy) / ${inputs.edge};
        ${outputs.gsplat}.rgba.a *= mix(1.0, 0.54, smoothstep(0.48, 0.86, edgeDistance));
      }
      if (${inputs.framing}.x > 0.0 && ${outputs.gsplat}.rgba.a > 0.0) {
        vec3 source = ${inputs.gsplat}.center;
        float pad = ${inputs.borderPadding};
        float limit = ${PHOTO_EDGE.end} + pad;
        if (source.z <= 0.0) {
          ${outputs.gsplat}.rgba.a = 0.0;
          ${outputs.gsplat}.scales = vec3(0.0);
        } else {
          vec2 uv = source.xy * ${inputs.framing} / max(0.001, source.z);
          vec2 border = abs(uv);
          if (${inputs.placed}.w > 0.0 && uv.y < 0.0) {
            // The phone usually stands behind the photo's camera, so it sees past the upper edge of near
            // objects (ceilings), where only blurry guessed splats exist. Also fade the top by the photo frame
            // as seen from the phone at placement (scaled to match at the focus depth).
            vec3 eye = ${inputs.placed}.xyz;
            float focusDepth = ${inputs.placed}.w;
            float seenY = ${inputs.framing}.y * ((source.y - eye.y) * (focusDepth - eye.z)
              / (max(source.z - eye.z, 0.001) * focusDepth) + eye.y / focusDepth);
            border.y = max(border.y, -seenY * ${PLACED_FRAME.toFixed(2)});
          }
          // Reject out-of-frame splats before quaternion/trig work; lower-edge ground can extend by 1/GROUND_EDGE.
          if (border.x >= limit || (uv.y <= 0.0 ? border.y >= limit : border.y * ${GROUND_EDGE.toFixed(2)} >= limit)) {
            ${outputs.gsplat}.rgba.a = 0.0;
            ${outputs.gsplat}.scales = vec3(0.0);
          } else {
            vec3 s = ${outputs.gsplat}.scales;
            float longest = max(s.x, max(s.y, s.z)), shortest = min(s.x, min(s.y, s.z));
            float middle = s.x + s.y + s.z - longest - shortest;
            float ground = 0.0;
            if (shortest < middle * ${GROUND_THIN.toFixed(2)}) {
              vec4 q = ${outputs.gsplat}.quaternion;
              float normalY = s.x <= shortest ? 2.0 * (q.x * q.y + q.w * q.z)
                : s.y <= shortest ? 1.0 - 2.0 * (q.x * q.x + q.z * q.z)
                : 2.0 * (q.y * q.z - q.w * q.x);
              ground = float(abs(normalY) > ${GROUND_NORMAL.toFixed(2)});
            }
            // Camera y points down: only the lower edge of the ground is extended.
            if (ground > 0.5 && uv.y > 0.0) border.y *= ${GROUND_EDGE.toFixed(2)};
            float rect = max(border.x, border.y);
            if (rect >= limit) {
              ${outputs.gsplat}.rgba.a = 0.0;
              ${outputs.gsplat}.scales = vec3(0.0);
            } else {
              // The sides and the lower edge thin out over a shorter band than the top, and only the upper
              // corners are rounded, so the lower part keeps its full width instead of narrowing to the middle.
              vec2 fade = border * vec2(${SIDE_EDGE.toFixed(2)}, uv.y > 0.0 ? ${LOWER_EDGE.toFixed(2)} : 1.0);
              float corners = uv.y < 0.0 ? 0.25 + length(max(fade - vec2(0.25), vec2(0.0))) * 0.80 : 0.0;
              float irregularity = 0.012 + 0.009 * sin(42.0 * uv.x + 13.0 * uv.y) * sin(37.0 * uv.y - 9.0 * uv.x);
              float start = mix(${PHOTO_EDGE.start}, ${PHOTO_EDGE.end}, ${inputs.tight});
              float density = 1.0 - smoothstep(start+pad, limit, max(max(fade.x, fade.y), corners)+irregularity);
              uint id = uint(${inputs.gsplat}.index);
              if (spatialRandom(id + 911u) > density * density) {
                ${outputs.gsplat}.rgba.a = 0.0;
                ${outputs.gsplat}.scales = vec3(0.0);
              } else {
                // Single-photo reconstructions stretch Gaussians along the camera ray and past the photo border;
                // cap their length against their width and viewing distance; from the original view they look the same.
                float reach = max(0.001, source.z) * mix(${STREAK_REACH.toFixed(3)}, ${GROUND_REACH.toFixed(3)}, ground);
                float maxMid = max(middle, 1e-6);
                float stretch = longest;
                if (ground > 0.5) {
                  stretch = maxMid * ${GROUND_RATIO.toFixed(2)};
                } else if (longest > maxMid * ${RAY_RATIO.toFixed(2)}) {
                  vec3 axis = quatVec(${outputs.gsplat}.quaternion, s.x >= longest ? vec3(1.0, 0.0, 0.0) : s.y >= longest ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0));
                  float along = abs(dot(axis, normalize(source)));
                  float ratio = mix(${STREAK_RATIO.toFixed(2)}, ${RAY_RATIO.toFixed(2)}, smoothstep(0.45, 0.8, along));
                  stretch = maxMid * ratio;
                }
                s = min(s, vec3(reach));
                if (longest > stretch) s = vec3(s.x >= longest ? min(s.x, stretch) : s.x, s.y >= longest ? min(s.y, stretch) : s.y, s.z >= longest ? min(s.z, stretch) : s.z);
                // The edge is made of whole round specks, never a translucent scaled-down strip.
                float speck = min(maxMid, max(0.001, source.z) * ${PHOTO_EDGE.grainSize});
                float roundness = 1.0 - smoothstep(0.22, 0.97, density);
                ${outputs.gsplat}.scales = mix(s, vec3(speck), roundness);
              }
            }
          }
        }
      }
      ${outputs.gsplat}.rgba.a *= ${inputs.visibility};
    `),
  })

  /** Narrow the edge band to `share` of its width given up (0 keeps it); returns whether it changed. */
  tighten(share: number) {
    const changed = this.tight.value !== share
    this.tight.value = share
    return changed
  }

  /** Phone position at placement in splat coordinates and the focus depth; omit to clear. */
  place(eye?: Vector3, focusDepth = 0) {
    const changed = this.placed.value.w !== (eye ? focusDepth : 0) || !!eye && (this.placed.value.x !== eye.x
      || this.placed.value.y !== eye.y || this.placed.value.z !== eye.z)
    if (eye) this.placed.value.set(eye.x, eye.y, eye.z, focusDepth)
    else this.placed.value.set(0, 0, 0, 0)
    return changed
  }

  update(focus: Vector3, hand: Vector3, radius: number, strength: number, reveal: number, visibility: number, time: number, edge = 0, compact = .60, framing?: Vector2, borderPadding = 0, grain = 0) {
    const grainWave = grain > 0 && reveal > 0 && reveal < 0.9999 && this.reveal.value > 0 && this.reveal.value < 0.9999
    const revealChanged = Math.abs(this.reveal.value - reveal) > (grainWave ? 0.016 : 1e-5)
    const changed = revealChanged || Math.abs(this.visibility.value-visibility) > 2e-4
      || Math.abs(this.edge.value-edge) > 1e-5 || this.compact.value !== compact || strength > 0 || this.strength.value > 0
      || this.framing.value.x !== (framing?.x ?? 0) || this.framing.value.y !== (framing?.y ?? 0)
      || this.borderPadding.value !== borderPadding || this.grain.value !== grain
    this.edge.value = edge
    this.compact.value = compact
    this.framing.value.set(framing?.x ?? 0,framing?.y ?? 0)
    this.borderPadding.value=borderPadding
    this.grain.value=grain
    this.focus.value.copy(focus)
    this.hand.value.copy(hand)
    this.radius.value = Math.max(.001, radius)
    this.strength.value = strength
    if (changed) this.reveal.value = reveal
    this.visibility.value = visibility
    this.fieldTime.value = strength > 0.00001 ? time / 1000 : 0
    return changed
  }
}
