import { dyno } from '@sparkjsdev/spark'
import { Vector2, Vector3 } from 'three'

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
  get fieldStrength() { return this.strength.value }
  readonly modifier = new dyno.Dyno({
    inTypes: { gsplat: dyno.Gsplat, reveal: 'float', focus: 'vec3', hand: 'vec3',
      radius: 'float', strength: 'float', visibility: 'float', fieldTime: 'float', edge: 'float', compact: 'float', framing: 'vec2', borderPadding:'float' },
    outTypes: { gsplat: dyno.Gsplat },
    inputs: { reveal: this.reveal, focus: this.focus, hand: this.hand,
      radius: this.radius, strength: this.strength, visibility: this.visibility, fieldTime: this.fieldTime, edge: this.edge, compact: this.compact, framing:this.framing, borderPadding:this.borderPadding },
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
      if (${inputs.reveal} < 0.9999) {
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
      if (${inputs.framing}.x > 0.0) {
        vec3 source = ${inputs.gsplat}.center;
        vec2 border = abs(source.xy * ${inputs.framing} / max(0.001,source.z));
        float edge = max(border.x,border.y);
        float corners = length(border);
        float pad = ${inputs.borderPadding};
        ${outputs.gsplat}.rgba.a *= (1.0 - smoothstep(0.43+pad,0.53+pad,edge)) * (1.0 - smoothstep(0.58+pad,0.72+pad,corners));
      }
      ${outputs.gsplat}.rgba.a *= ${inputs.visibility};
    `),
  })

  update(focus: Vector3, hand: Vector3, radius: number, strength: number, reveal: number, visibility: number, time: number, edge = 0, compact = .60, framing?: Vector2, borderPadding = 0) {
    const changed = Math.abs(this.reveal.value-reveal) > 1e-5 || Math.abs(this.visibility.value-visibility) > 2e-4
      || Math.abs(this.edge.value-edge) > 1e-5 || this.compact.value !== compact || strength > 0 || this.strength.value > 0
      || this.framing.value.x !== (framing?.x ?? 0) || this.framing.value.y !== (framing?.y ?? 0)
      || this.borderPadding.value !== borderPadding
    this.edge.value = edge
    this.compact.value = compact
    this.framing.value.set(framing?.x ?? 0,framing?.y ?? 0)
    this.borderPadding.value=borderPadding
    this.focus.value.copy(focus)
    this.hand.value.copy(hand)
    this.radius.value = Math.max(.001, radius)
    this.strength.value = strength
    this.reveal.value = reveal
    this.visibility.value = visibility
    this.fieldTime.value = strength > 0.00001 ? time / 1000 : 0
    return changed
  }
}
