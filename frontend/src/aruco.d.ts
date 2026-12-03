type Pixel = { x: number; y: number }
type Marker = { id: number; corners: Pixel[]; hammingDistance?: number }
declare module 'js-aruco2' {
  export const AR: {
    Detector: new (options: {dictionaryName: string; maxHammingDistance: number}) => {
      detect(image: { width: number; height: number; data: Uint8ClampedArray }): Marker[]
    }
  }
}
declare module 'js-aruco2/src/posit1.js' {
  export const POS: {
    Posit: new (size: number, focal: number) => {
      pose(corners: Pixel[]): {
        bestRotation: number[][]; bestTranslation: number[]
        alternativeRotation: number[][]; alternativeTranslation: number[]
      }
    }
  }
}
