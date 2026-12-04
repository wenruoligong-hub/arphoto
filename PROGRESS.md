# 进度

项目根目录为 `/Users/cx/Documents/ChatGPT/arphoto/spatial-photo`。启动入口为 `scripts/start.sh`。目前 MAC HTTPS 为 `https://127.0.0.1:8443`，Wi‑Fi HTTPS 为 `https://192.168.31.29:8443`。本机 CA 配置文件和手机配对二维码由启动脚本自动维护，内容在 `data/tls/` 和 `data/connect/`。

## 已完成

- ARM64、Python 3.13、PyTorch 2.8 和 MPS 已检测。Homebrew 与当前 macOS 版本的安装兼容问题已通过使用上游发布的 uv 和 mkcert 独立程序解决。Apple SHARP 的 2.7 GB 权重已下载并验证 SHA-256。
- 本地 API、串行可取消任务、照片方向/色彩校正、内容哈希缓存、原始 PLY、移动压缩 PLY、播放和诊断页面已部署。独立基准和实际排队生成都使用了 MPS。
- Spark WebGL2 渲染、离线 MediaPipe、ArUco 3D 位姿、实验自然图像跟踪、触摸备用操作、GPU 高斯效果、合成录制和局域网证书配置已实现。
- 完成一次正常的浏览器回归检查。HTTP、HTTPS、WebGL 恢复、真实推理、手部视频夹具、定位丢失及复位均有对应测试。
- 二次 bootstrap 已完成，并正确复用权重、任务结果和证书。

## 高清版

- 已有三个场景已从原始 PLY 补齐高清压缩资产。默认三维预览使用扩展精度位置和全量高斯，AR 自动从最高细节预算开始。调试面板可选「高清 · 全量」。
- 上一版本的 Mac Chrome 600 秒 AR 测试视频稳定运行，桌面 WebKit 已完成对应的三维渲染预检。真机请按 README 连接和授权后运行 `/diagnostics`。
- 高清版截图、浏览器诊断、服务检查与验证日志位于 `logs/`，指标见 `TEST_REPORT.md`。

## 照片 AR

- 拍摄端从三维预览直接打开「照片 AR」。展示手机用系统相册显示原图即可。
- 拍摄端实时匹配照片纹理，处理指尖聚拢、向外挥动触发、高清高斯展开和录制。模拟摄像头测试检查增强层出现时的原始视频像素。
- 真实双手机手势和屏幕反光条件仍需真机检验。
