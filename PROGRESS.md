# 进度

项目根目录为 `/Users/cx/Documents/ChatGPT/arphoto/spatial-photo`。启动入口为 `scripts/start.sh`。目前 MAC HTTPS 为 `https://127.0.0.1:8443`，Wi‑Fi HTTPS 为 `https://192.168.31.29:8443`。本机 CA 配置文件和手机配对二维码由启动脚本自动维护，内容在 `data/tls/` 和 `data/connect/`。

## 已完成

- ARM64、Python 3.13、PyTorch 2.8 和 MPS 已检测。Homebrew 与当前 macOS 版本的安装兼容问题已通过使用上游发布的 uv 和 mkcert 独立程序解决。Apple SHARP 的 2.7 GB 权重已下载并验证 SHA-256。
- 本地 API、串行可取消任务、照片方向/色彩校正、内容哈希缓存、原始 PLY、移动压缩 PLY、播放和诊断页面已部署。独立基准和实际排队生成都使用了 MPS。
- Spark WebGL2 渲染、离线 MediaPipe、ArUco 3D 位姿、实验自然图像跟踪、触摸备用操作、GPU 高斯效果、合成录制和局域网证书配置已实现。
- 完成一次正常的浏览器回归检查。HTTP、HTTPS、WebGL 恢复、真实推理、手部视频夹具、定位丢失及复位均有对应测试。
- 二次 bootstrap 已完成，并正确复用权重、任务结果和证书。

## 续接

- 完整复测和桌面 AR 10 分钟测试正在执行，见 `logs/final-test.log`。10 分钟诊断文件成功后应位于 `logs/chrome-ar-endurance.json`。
- 最新待核验结果采用同一服务的桌面 WebKit 手机布局与合成测试视频。真机请按 README 安装 CA、配对、授权后置镜头，再运行 `/diagnostics`。
- 运行 `scripts/doctor.sh` 确认服务存活。将最终测试数值追加到 `TEST_REPORT.md`，保留用户数据和生成资产于忽略目录。
