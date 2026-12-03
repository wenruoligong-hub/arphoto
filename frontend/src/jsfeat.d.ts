declare module 'jsfeat' {
  type Corner = { x: number; y: number; score: number; angle: number }
  type Point = { x: number; y: number }
  type Mat = { cols: number; rows: number; data: Float32Array | Uint8Array }
  interface Homography {
    run(from: Point[], to: Point[], matrix: Mat, count: number): number
  }
  const jsfeat: {
    U8C1_t: number
    F32C1_t: number
    matrix_t: new (cols: number, rows: number, type: number) => Mat
    keypoint_t: new (x: number,y: number,score: number,level: number,angle: number) => Corner
    imgproc: {
      grayscale(data: Uint8ClampedArray, width: number, height: number, output: Mat): void
      gaussian_blur(src: Mat, dst: Mat, size: number, sigma: number): void
      resample(src: Mat, dst: Mat, width: number, height: number): void
    }
    fast_corners: {
      set_threshold(threshold: number): void
      detect(input: Mat, output: Corner[], border: number): number
    }
    orb: { describe(input: Mat, corners: Corner[], count: number, output: Mat): void }
    motion_model: { homography2d: new () => Homography }
    ransac_params_t: new (size: number, threshold: number, eps: number, prob: number) => object
    motion_estimator: {
      ransac(params: object, kernel: Homography, from: Point[], to: Point[], count: number,
        output: Mat, mask: Mat, iterations: number): boolean
    }
  }
  export default jsfeat
}
