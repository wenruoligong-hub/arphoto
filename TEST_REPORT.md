# 实际测试报告

测试日期为 2026-12-04（中国标准时间）。测试机为 MacBook Air Mac17,3 / Apple M5 / 24 GB，macOS 27.2.1，Python 3.13.11，torch 2.8.0。

## 生成与部署

| 实测项 | 结果 |
| --- | --- |
| PyTorch MPS | 可用；MPS 张量运算检查通过 |
| 真实独立 SHARP 基准 | MPS 推理及模型后处理 11.61 秒，含权重加载和资产处理 23.17 秒 |
| 内置场景的实际排队生成 | MPS 推理及模型后处理 26.11 秒，同期 Mac 执行了其他工作；子进程生成 41.81 秒 |
| SHARP 原始高斯数、大小 | 1,179,648 / 66,061,086 bytes（63.0 MiB） |
| 移动压缩高斯数、大小 | 550,000 / 8,955,388 bytes（8.5 MiB） |
| 资产属性 | 原始高斯有限坐标、非退化范围及单位四元数，压缩 PLY 块与计数均已检验 |
| 服务 | Mac 回环与 Wi‑Fi 地址的 TLS 验证通过，CA SAN 包含 `127.0.0.1`、`localhost`、`192.168.31.29` |
| iOS 描述文件 | 下载响应类型和内容校验通过，配置中只有与本机 CA 一致的公开证书载荷 |

SHARP 的网络在 MPS 上运行。报告中的时间覆盖其 `predict_image` 后处理，官方实现的双精度协方差分解在 CPU 上执行。两次 MPS 作业均未整体回退到 CPU。独立基准原始记录位于 `logs/benchmark.log`。

## 自动化验证

- 已验证真实上传与阶段展示、重复缓存、生成资产加载、任务失败与取消路径、HEIC/WebP/JPEG/PNG 解析、来源与路径保护、超限上传及场景删除。
- Vitest 10 项通过，覆盖实际定位卡检测、合成位姿的三维旋转/平移、竖屏裁切投影、捏合迟滞、射线求交、跟踪丢失状态，以及模拟手部点驱动的抓取、拖动、释放和收回。
- 桌面 Chrome 使用真实 SHARP 资产验证原始 PLY 和压缩 PLY、WebGL context loss 恢复、视差变化和诊断导出。Playwright WebKit 完成过竖屏布局、压缩 PLY 渲染和拒绝摄像头后的预览。
- Chrome 的明确标注测试视频通过同一 MediaStream 向 ArUco 与 MediaPipe 提供帧。MediaPipe Worker 实际检测到 21 个关键点。跟踪丢失恢复、触摸展开、局部排斥场渐消和实验 ORB 图案定位已通过。Chrome 合成录制由 ffprobe 识别为 H.264 MP4，1280 × 720，名义 30 fps，2.23 秒，283,533 bytes。Chrome 取样曾记录 58.3 fps，P95 16.7 ms，手势频率 17.1 Hz，手部推理 33.7 ms，均来自 Mac 桌面测试。
- 上一版本的桌面 Chrome AR 测试视频连续运行 600 秒，平均 60.0 fps，累计 36,476 帧，未发生上下文丢失。桌面 WebKit 的合成摄像头夹具收到权限拒绝，真机相机仍待验收。日志见 `logs/final-test.log` 和 `logs/chrome-ar-endurance.json`。

## iPhone 17 Pro Max 验收

本机 `xcrun devicectl list devices` 仅列出模拟设备。真机可在 Safari 的 `/diagnostics` 开启联调，测试摄像头授权、原照片距离和角度、指尖聚拢和外挥、IMU、锁屏和横竖屏恢复、竖屏录制及十分钟大场景性能，并导出 JSON。Playwright 的 WebKit 手机视窗结果属于桌面预检，真机 FPS 和交互延迟待测。

单图 SHARP 主要适合近原始视角，极端侧角仍会显示拉伸、浮点与不可见区域缺失。AR 锚定依赖可见平面。手掌深度和局部扰动为空间近似，场景中的真实遮挡与 LiDAR 深度不在本地 Safari 实现范围内。


## 高清版更新

- 同一张示例的默认三维预览，从旧版绘制 250,000 个高斯提高到 1,179,648 个。高清压缩文件为 19,206,805 bytes（18.3 MiB），比原始 PLY 小约 71%。已有三个场景从原始 PLY 本地生成高清资产，无需重新运行 SHARP。
- Mac Chrome、1250 × 900 视窗的原始视角下，同一中心裁切区域相对于归一化照片的 PSNR 从 23.0 dB 增至 29.4 dB。两次短时预览取样约为 58.3 和 55.5 fps，P95 均为 16.8 ms。结果限于此场景和设备。前后对照与截图保存到 `logs/quality-comparison.jpg`、`logs/quality-before.png` 和 `logs/quality-after.png`。
- 高清模式开关、LOD 动态适配与手机真机帧率属于不同指标。真机的高画质连续性和最大可用帧率待测。
- 高清版 Chrome 5 项端到端用例和 WebKit 手机视窗 2 项预检已通过。WebKit 440 × 956 视窗以 DPR 2.4 绘制约 118 万个高斯，短时预览快照约为 56.1 fps。桌面 Chrome AR 测试视频的自动画质短时快照为 60.0 fps，实际选中约 68 万高斯。

## 拍摄端照片 AR

- 单元测试共 17 项，覆盖模糊小照片亮度匹配、歧义拒绝、照片四角投影、丢手复位、捏合和外挥。用用户提供的拍摄端截图模拟摄像头输入，Chrome 识别到 `IMG_5107` 原照片，MediaPipe 从截图识别到 21 个手部关键点并触发粒子聚拢。随后平移截图里的手部区域模拟外挥，模型完成展开，落点的估计相机深度从 0.40 米增至 1.07 米。
- Chrome 端到端用模拟摄像头拍摄普通照片，分别验证 Worker 和主线程匹配路径。原始摄像头的照片像素在粒子聚拢前后相同。触摸备用操作验证照片遮罩、19,872 颗粒子、聚拢与真实 Gaussian Splatting 展开，并验证落点相机深度超过照片深度的 2.6 倍、录制和重置。
- Chrome 和 WebKit 分别验证兼容展示页只有原图。Chrome 合成录制经 ffprobe 确认为 H.264 1280×720 MP4。测试视频和截图分别在 `logs/photo-transfer-record.mp4`、`logs/photo-transfer-held.png`、`logs/photo-transfer-placed.png`。
- Playwright WebKit 的合成相机权限受限，拍摄端相机测试在 Chrome 完成。真实双机的捏合和外挥、不同环境的屏幕反光、遮挡下的识别与 iPhone 帧率尚待实测。
- 浏览器回归共 11 项通过，5 项按浏览器能力或重复覆盖规则跳过。真实上传与重建用例在单独的 Playwright 输出目录复测通过。上一版后端测试 8 项通过，1 项独立的 MPS 压测按配置跳过。
