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

- CameraManager 的唯一视频流供 WebGL 背景、ArUco、MediaPipe 和录制共用。摄像头帧留在浏览器。IndexedDB 保存最近查看的场景 ID，场景资产由 Mac 提供。
- ArUco Worker 检测四角，主线程使用平面 POSIT 获取尺度化旋转和平移，验证像素重投影误差及相邻姿态，再对位置 EMA、旋转 SLERP。Three.js 投影和手势射线使用同一套内参以及 object-fit 裁剪。默认从视角估计焦距，可用正视已知尺寸和实测距离标定。
- 实验模式用 JSFeat FAST/ORB、Hamming 匹配和 RANSAC 单应矩阵跟踪已知平面。无需环境布置之外的标签，但要求参考图纹理、实际宽度和近似平面，适用于打印照片或书封。图案跟踪使用同一套标定、姿态和平滑，用户可随时切回 ArUco。短时失锁可用获授权的设备方向辅助旋转，平移仍取自视觉定位。
- MediaPipe 在支持的浏览器优先尝试模块 Worker 和本地 WASM 模型，失败时重建为节流的主线程检测。手势采用归一化掌宽、两帧捏合确认、阈值迟滞和短时丢失容忍。手部二维坐标通过真实相机投影射线与代理球、平面求交。掌宽变化提供有限相对深度，环境遮挡和深度仍属于浏览器能力限制。
- Three.js + Spark 使用 WebGL2 执行 Gaussian Splatting。RDF 经 X 轴半周转换为 RUB。独立的预览相机限制单图的偏航、俯仰偏移。Dyno 修改器执行粒子展开、边缘淡化、局部排斥场和恢复。画质管理根据帧时间、长任务和手势耗时调节渲染 DPR、高斯预算及视觉刷新频率。合成录制从同一视频源绘制真实画面，然后合成透明的 WebGL 图层。

## 双机照片粒子

展示手机只需要在系统相册里显示原照片。拍摄端的默认 AR 入口取已选场景的 JPEG 建立 ORB 参考图，从单应矩阵获取照片四角、中心参考方框和相机位姿。当特征不足时，以多尺度亮度相关性估计照片矩形。参考匹配优先在 Worker 执行，也可在线程不可用时以较低频率运行在拍摄端的主线程。

首次锁定后保存照片四角和相机位姿，暂停照片匹配，直到主动重置。约两万颗粒子从缓存的四角移向指尖。松开后，用拍摄相机的内参把 Spark 场景放在固定的世界位姿。通过模型原始图像边界上的透明渐变融合实时视频。

漫游方向来自设备传感器。`CameraMotion` 优先在 Worker 中对低分辨率视频做双向金字塔光流，排除手部附近的点，再在近似环境深度上解算相机平移。运动结果经短时预测和平滑应用于视角。低纹理或特征丢失时保留最近一次位置。此方式有尺度和累计漂移误差。

`HandMatte` 用相同的摄像头裁切参数把手部关键点投到屏幕坐标，降低对应区域高斯的不透明度以显示实拍手部。录制复用相同的相机和 WebGL 图层。

`backend/app/roam.py` 由原始 PLY 投影估算粗粒度的可见深度，沿深度跃变向前景背后延伸邻近的远处颜色和深度，并增加轻量的表面支撑和边缘缓冲。新旧场景都由同一函数产出 `roam-v1.compressed.ply`。拍摄端在改变观察位置或方向后，把补层绘制在原模型下面。原始图层的透明度决定补层露出的范围，手部合成作用于两个图层。

照片 AR 的极清模式后台加载原始 PLY，关闭 LoD 并使用设备屏幕像素比，上限为 3。Spark 按视线深度排序，相机平移会给所有深度加相同的量，因此只在方向或模型变化时重排。手部透明合成只覆盖手部包围区域。1080p 录像按新摄像头帧合成。

## AIHome 和 Home Assistant 扩展契约

在现有 `/api/scenes/{uuid}` 上复用场景标识、只读资产清单和场景生成元数据。后续可选的本地适配器负责为 AIHome 导入场景引用和预览缩略图，独立发放限定资源的访问凭据，每次读取前在 Mac 校验作用域和过期时间。

Home Assistant 自定义集成可将场景 ID 和工作队列状态作为只读实体；可选服务 `spatial_photo.open_scene` 向已配对终端发送场景引用。完成、失败和用户主动切换场景可映射为事件。场景引用比转发照片或模型适合家庭自动化；采集、渲染和录制由终端完成。

## 上游依赖和许可

| 项目 | 已用版本或来源 | 许可入口 |
| --- | --- | --- |
| Apple SHARP 代码 | `aed6527499ef91cba3b54c18d49a870f25947190` | [Apple 软件许可](https://github.com/apple-aiml-research/ml-sharp/blob/aed6527499ef91cba3b54c18d49a870f25947190/LICENSE)及[子组件声明](https://github.com/apple-aiml-research/ml-sharp/blob/aed6527499ef91cba3b54c18d49a870f25947190/ACKNOWLEDGEMENTS) |
| Apple SHARP 模型 | `sharp_2572gikvuh.pt`，SHA-256 `94211a75198c47f61fca7d739ba08a215418d8d398d48fddf023baccc24f073d` | [Apple Machine Learning Research Model License](https://github.com/apple-aiml-research/ml-sharp/blob/aed6527499ef91cba3b54c18d49a870f25947190/LICENSE_MODEL)，适用于非商业科研，排除产品开发和商业用途 |
| Spark / Three.js | 2.4.0 / 0.180.0 | MIT；[Spark](https://github.com/sparkjsdev/spark/blob/main/LICENSE)、[Three.js](https://github.com/mrdoob/three.js/blob/dev/LICENSE) |
| PlayCanvas SplatTransform | 3.13.1 | [MIT](https://github.com/playcanvas/splat-transform/blob/main/LICENSE) |
| js-aruco2 / JSFeat | 2.0.0 / 0.0.8 | MIT；[ArUco](https://github.com/damianofalcioni/js-aruco2/blob/master/LICENSE.txt)、[JSFeat](https://github.com/inspirit/jsfeat/blob/master/LICENSE) |
| MediaPipe | Tasks Vision 1.2.3，Hand Landmarker FP16 v1 | SDK 为 [Apache 2.0](https://github.com/google-ai-edge/mediapipe/blob/master/LICENSE)，模型从[官方 Hand Landmarker 文档](https://developers.google.com/edge/mediapipe/solutions/vision/hand_landmarker)指定地址安装 |
| Python 应用 | Python 3.13.11，PyTorch 2.8.0，FastAPI 0.135.1，Uvicorn 0.41.0，Pillow 11.3.0，NumPy 2.3.3，plyfile 1.1.2 | 分别依照上游许可；[PyTorch](https://github.com/pytorch/pytorch/blob/main/LICENSE)、[FastAPI](https://github.com/fastapi/fastapi/blob/master/LICENSE)、[plyfile GPL-3.0-or-later](https://github.com/dranjan/python-plyfile/blob/master/COPYING) |
| 示例照片 | Jaime Reimer 的 Moraine Lake 照片 | [照片和摄影者](https://www.pexels.com/photo/beautiful-view-of-moraine-lake-2662116/)、[Pexels 许可](https://www.pexels.com/license/) |
| 手部测试图 | Google MediaPipe `thumb_up.jpg` | [官方测试图](https://storage.googleapis.com/mediapipe-assets/thumb_up.jpg)，下载到本地测试缓存 |

依赖版本见 `frontend/package-lock.json`、`backend/requirements.txt` 和固定 SHARP 提交中的上游依赖清单。Git 忽略用户数据、证书私钥、配对凭据、模型权重、生成资产、测试视频和日志。
