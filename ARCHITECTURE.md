# Spatial Photo 架构

## Mac 重建与资产

```text
Safari 上传照片 → FastAPI 解析并限流 → SQLite 串行任务
→ Pillow 校正 EXIF / ICC → Apple SHARP + PyTorch MPS
→ 原始 PLY → 属性验证 → 全量高清与分层筛选的移动版压缩 PLY
→ 单一 HTTPS Origin 提供场景、缩略图和 metadata.json
```

- `backend/app/jobs.py` 持久化任务阶段与内容哈希。文件原子发布，队列中和生成中可取消。任务子进程和命令行基准共用推理锁。原始上传在处理结束后清理。生成库保留去除 EXIF 的归一化照片与原始模型。
- `backend/app/reconstruct.py` 调用固定版本的 SHARP 网络和导出，记录设备以及权重载入、推理、导出、优化的时间。MPS 算子回退默认开启。自动模式在 MPS 推理异常后可退回完整 CPU 执行并记录原因。
- `backend/app/assets.py` 读取 SHARP 的 RDF 坐标、WXYZ 四元数、对数尺度、logit 透明度和 sRGB SH DC。移动优化按图像网格、深度分层、透明度和投影占面积排序。高清压缩版保留全部通过校验的高斯。原 PLY 独立保留，已有场景可由 `python -m backend.app.upgrade_quality` 从保存的原始 PLY 生成高清资产。浏览器使用固定版本 Spark 读取压缩 PLY，默认预览走全量数据和扩展精度位置路径，AR 由 Worker 生成和选择多级细节。
- Uvicorn 分别监听 Mac 回环地址和选定的局域网 IPv4。配对凭据通过二维码的 URL 片段传入，再交换为 Secure SameSite HttpOnly Cookie。上传、场景和详细诊断需要配对。证书下载端口专门提供公开根证书或安装描述文件。路径由 UUID 和固定资产名称隔离。

## 浏览器相机、定位和交互

- CameraManager 的唯一视频流供 WebGL 背景、ArUco、MediaPipe 和光流共用。摄像头帧留在浏览器。IndexedDB 保存最近查看的场景 ID，场景资产由 Mac 提供。
- ArUco Worker 检测四角，主线程使用平面 POSIT 获取尺度化旋转和平移，验证像素重投影误差及相邻姿态，再对位置 EMA、旋转 SLERP。Three.js 投影和手势射线使用同一套内参以及 object-fit 裁剪。默认从视角估计焦距，可用正视已知尺寸和实测距离标定。
- 实验模式用 JSFeat FAST/ORB、Hamming 匹配和 RANSAC 单应矩阵跟踪已知平面。无需环境布置之外的标签，但要求参考图纹理、实际宽度和近似平面，适用于打印照片或书封。图案跟踪使用同一套标定、姿态和平滑，用户可随时切回 ArUco。短时失锁可用获授权的设备方向辅助旋转，平移仍取自视觉定位。
- MediaPipe 在支持的浏览器优先尝试模块 Worker 和本地 WASM 模型，失败时重建为节流的主线程检测。手势采用归一化掌宽、两帧捏合确认、阈值迟滞和短时丢失容忍。手部二维坐标通过真实相机投影射线与代理球、平面求交。掌宽变化提供有限相对深度，环境遮挡和深度仍属于浏览器能力限制。
- Three.js + Spark 使用 WebGL2 执行 Gaussian Splatting。RDF 经 X 轴半周转换为 RUB。独立的预览相机限制单图的偏航、俯仰偏移。Dyno 修改器执行粒子展开、边缘淡化、局部排斥场和恢复。画质管理根据帧时间、长任务和手势耗时调节渲染 DPR、高斯预算及视觉刷新频率。网页不录制视频，需要时使用手机系统录屏。

## 双机照片粒子

展示手机只需要在系统相册里显示原照片。拍摄端的默认 AR 入口取已选场景的 JPEG 建立 ORB 参考图，从单应矩阵获取照片四角、中心参考方框和相机位姿。当特征不足时，以多尺度亮度相关性估计照片矩形。参考匹配优先在 Worker 执行，也可在线程不可用时以较低频率运行在拍摄端的主线程。

首次锁定后保存照片四角和相机位姿，暂停照片匹配，直到主动重置。约两万颗粒子从缓存的四角移向指尖。松开后，用拍摄相机的内参把 Spark 场景放在固定的世界位姿。通过模型原始图像边界上的透明渐变融合实时视频。

漫游方向来自设备传感器。`CameraMotion` 优先在 Worker 中对低分辨率视频做双向金字塔光流，排除手部附近的点，再在近似环境深度上解算相机平移。运动结果经短时预测和平滑应用于视角。低纹理或特征丢失时保留最近一次位置。此方式有尺度和累计漂移误差。

手部关键点只用于捏合、松开和拖拽的手势判断，以及光流估计时排除手部区域，不再对高斯做手部抠图。

`backend/app/roam.py` 由原始 PLY 投影估算粗粒度的可见深度，沿深度跃变向前景背后延伸邻近的远处颜色和深度，并增加轻量的表面支撑和边缘缓冲。新旧场景都由同一函数产出 `roam-v1.compressed.ply`。拍摄端在改变观察位置或方向后，把补层绘制在原模型下面。原始图层的透明度决定补层露出的范围。

照片 AR 的极清模式后台加载原始 PLY，关闭 LoD 并使用设备屏幕像素比，上限为 3。Spark 按视线深度排序，相机平移会给所有深度加相同的量，因此只在方向或模型变化时重排。

## AIHome 和 Home Assistant 扩展契约

在现有 `/api/scenes/{uuid}` 上复用场景标识、只读资产清单和场景生成元数据。后续可选的本地适配器负责为 AIHome 导入场景引用和预览缩略图，独立发放限定资源的访问凭据，每次读取前在 Mac 校验作用域和过期时间。

Home Assistant 自定义集成可将场景 ID 和工作队列状态作为只读实体；可选服务 `spatial_photo.open_scene` 向已配对终端发送场景引用。完成、失败和用户主动切换场景可映射为事件。场景引用比转发照片或模型适合家庭自动化；采集和渲染由终端完成。

## 上游依赖和许可

| 项目 | 已用版本或来源 | 许可入口 |
| --- | --- | --- |
| Apple SHARP 代码 | `aed6527499ef91cba3b54c18d49a870f25947190` | [Apple 软件许可](https://github.com/apple-aiml-research/ml-sharp/blob/aed6527499ef91cba3b54c18d49a870f25947190/LICENSE)及[子组件声明](https://github.com/apple-aiml-research/ml-sharp/blob/aed6527499ef91cba3b54c18d49a870f25947190/ACKNOWLEDGEMENTS) |
| Apple SHARP 模型 | `sharp_2572gikvuh.pt`，SHA-256 `94211a75198c47f61fca7d739ba08a215418d8d398d48fddf023baccc24f073d` | [Apple Machine Learning Research Model License](https://github.com/apple-aiml-research/ml-sharp/blob/aed6527499ef91cba3b54c18d49a870f25947190/LICENSE_MODEL)，适用于非商业科研，排除产品开发和商业用途 |
| Spark / Three.js | 2.4.0 / 0.180.0 | MIT；[Spark](https://github.com/sparkjsdev/spark/blob/main/LICENSE)、[Three.js](https://github.com/mrdoob/three.js/blob/dev/LICENSE) |
| PlayCanvas SplatTransform | 3.13.1 | [MIT](https://github.com/playcanvas/splat-transform/blob/main/LICENSE) |
| PlayCanvas Engine | 2.24.3 | [MIT](https://github.com/playcanvas/engine/blob/main/LICENSE) |
| js-aruco2 / JSFeat | 2.0.0 / 0.0.8 | MIT；[ArUco](https://github.com/damianofalcioni/js-aruco2/blob/master/LICENSE.txt)、[JSFeat](https://github.com/inspirit/jsfeat/blob/master/LICENSE) |
| MediaPipe | Tasks Vision 1.2.3，Hand Landmarker FP16 v1 | SDK 为 [Apache 2.0](https://github.com/google-ai-edge/mediapipe/blob/master/LICENSE)，模型从[官方 Hand Landmarker 文档](https://developers.google.com/edge/mediapipe/solutions/vision/hand_landmarker)指定地址安装 |
| Python 应用 | Python 3.13.11，PyTorch 2.8.0，FastAPI 0.135.1，Uvicorn 0.41.0，Pillow 11.3.0，NumPy 2.3.3，plyfile 1.1.2 | 分别依照上游许可；[PyTorch](https://github.com/pytorch/pytorch/blob/main/LICENSE)、[FastAPI](https://github.com/fastapi/fastapi/blob/master/LICENSE)、[plyfile GPL-3.0-or-later](https://github.com/dranjan/python-plyfile/blob/master/COPYING) |
| 示例照片 | Jaime Reimer 的 Moraine Lake 照片 | [照片和摄影者](https://www.pexels.com/photo/beautiful-view-of-moraine-lake-2662116/)、[Pexels 许可](https://www.pexels.com/license/) |
| 手部测试图 | Google MediaPipe `thumb_up.jpg` | [官方测试图](https://storage.googleapis.com/mediapipe-assets/thumb_up.jpg)，下载到本地测试缓存 |

依赖版本见 `frontend/package-lock.json`、`backend/requirements.txt` 和固定 SHARP 提交中的上游依赖清单。Git 忽略用户数据、证书私钥、配对凭据、模型权重、生成资产、测试视频和日志。

## 多引擎与移动资产

`Generation` 定义引擎、投影、横向视角、细化模式和点数上限。SQLite 保留旧任务和默认 SHARP 缓存键，新配置独立缓存。前端读取后端就绪状态，显式选择后才发送照片。摄像头帧、手部跟踪和渲染均在浏览器。Mac 的队列继续串行写出临时资产、检查后原子发布。

统一交换格式为 OpenCV RDF 的二进制 3DGS PLY，采用 WXYZ 四元数、对数半轴、logit 透明度和 SH 颜色。FlashWorld 额外将世界坐标、四元数和二阶 SH 方向一起旋转并调整系数排列，尺度标记为相机路径单位。Marble 保留官方生成世界的坐标方向，应用返回的米制倍率与地面偏移。旧版 Spark、照片识别和粒子入口继续工作。远程部署细节见 [模型与许可](MODEL_ENGINES.md)。

Apple 的固定 1536×1536 推理保持原样。分块模式按源照片分辨率生成 2×2、3×3 或 4×4 重叠裁块。局部输出使用源相机焦距，按裁块中心与主点差值将高斯中心及协方差映射到完整图像。以原图预测的前景深度稳健拟合尺度，排除深度不连续处、全局不支持的射线和尺度不一致的点。在细网格内保留可信度最高的点，按边缘权重渐变，并使用源图取样纠正裁块颜色。目标预算是上限。有效点统计以几何合法及 alpha ≥ 0.018 定义。

完整 PLY、SPZ、全量压缩 PLY、约 55 万点移动资产及约 18 万点流畅资产使用同一清洗和分层抽样。Spark 处理 GPU 视锥裁剪与动态 LOD。新资产在自动模式随帧时间选择像素比和点数，密集资产首次预览使用移动版，手动极清保留全量入口。高精度模式及旧资产无需依赖远程服务。

本项目的 SPZ v3 在文件中保留 canonical PLY 的 RDF 数值，供现有 Spark 读取。将该资产交给默认按 RUB 解释的其他应用时，需要按导出元数据应用一次绕 X 轴 180° 的旋转。

## SHARP 与多视角融合

`python -m backend.app.fuse SHARP场景ID 多视角场景ID` 用同一张展示照片的两个已有场景生成新场景，不重新推理或训练。SHARP 的原始高斯原样作为主层，所以正面细节不变。两个场景都以展示照片相机为原点，对齐分两步：先配准两张发布的照片，得到把多视角相机像素映射到 SHARP 相机像素的线性射线映射；再在两层的前表面之间用稳健的幂函数拟合到相机的距离，把多视角高斯沿各自的视线移动，位置和协方差一起变换。对齐后的多视角高斯取代单图补洞层，作为 `roam-v1.compressed.ply` 发布，照片 AR 在移动或转动后把它画在 SHARP 下面，并且不做照片边框淡出。新场景通过硬链接复用 SHARP 的资产。

## 照片 AR 的 WebGPU 渲染

支持 WebGPU 的浏览器（iOS 26 起的 Safari、桌面 Chrome）在照片 AR 中改用 PlayCanvas 2.24.3 渲染高斯：剔除、投影和深度排序每帧在 GPU 计算着色器中完成，不再从 GPU 读回深度、也不经 Worker 排序。`webgpu-splats.ts` 在摄像头视频和 Three.js 画布之间加一块 WebGPU 画布，先把场景和补洞层画到离屏图层，再用与 WebGL 相同的阈值不透明合成。场景摆放、相机位姿和带 object-fit 裁切的投影矩阵都取自 Three.js，两块画布对齐；Three.js 只继续绘制粒子。逐粒泼溅和照片边缘溶出改写为 WGSL，在复制到工作缓冲时执行，只有效果参数变化时才重新复制。iPhone 实测比 WebGL 更卡，因此默认仍用 Spark/WebGL，只有网址带 `?webgpu` 时才启用这条路径。三维预览仍使用 Spark。
