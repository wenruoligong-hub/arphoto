# Spatial Photo

用普通照片生成可在 Safari 里观察、摆放和互动的三维高斯场景。Mac 运行 Apple SHARP，iPhone Safari 处理后置摄像头、ArUco 定位、手势和渲染。场景库与重建服务运行在同一局域网 HTTPS 入口。

## 第一次在 iPhone 使用

1. 让 Mac 和 iPhone 连接同一个 Wi‑Fi。在 iPhone Safari 打开启动终端显示的 **iPhone CA** 地址，允许下载 Spatial Photo LAN CA 描述文件。也可以用 AirDrop 从本机发送 `data/tls/spatial-photo-ca.mobileconfig`。
2. 在「设置 → 已下载描述文件」安装。如果没有此入口，到「设置 → 通用 → VPN 与设备管理」打开 Spatial Photo LAN CA。
3. 在「设置 → 通用 → 关于本机 → 证书信任设置」启用刚安装的本地 CA 的完全信任。证书显示名称通常以 `mkcert` 开头。[Apple 的 iPhone 证书信任说明](https://support.apple.com/en-ie/102390)
4. 用 iPhone 相机扫描启动终端的项目二维码，或扫描 `data/connect/iphone-qr.png`。二维码打开 Safari 并完成配对。手动输入 HTTPS 地址时，可在网页的「连接 Mac」里填入终端显示的配对码。

首页的「山间静水 → 三维预览」可以马上试用。高清预览默认保留原模型的有效高斯。AR 默认「自动 · 优先细节」，设备负荷上升时会调整细节。需要查看 AR 全量高斯时，在右上角调试面板选「画质 → 高清 · 全量」。自己的照片从「从相册选取照片」上传，重建完成后点「查看三维结果」。支持 JPG、PNG、WebP、HEIC/HEIF，默认每张 30 MB。

## 开始 AR

1. 在 Mac 或另一台屏幕打开网页的「定位卡」，也可打印。默认测量黑色方框的外边长为 15 cm。若实际尺寸不同，在手机 AR 右上角调试面板修改。
2. 在 iPhone 的三维预览点「开启 AR」，允许后置摄像头，镜头朝向完整定位卡。手机横竖屏都可使用，竖屏录制输出为 720 × 1280。
3. 显示「定位稳定」后，把拇指和食指移动到微缩场景附近捏合。移动手再松开即可放置。触摸备用操作是点「放置并展开」，或切到「移动」后拖动、松手。默认拖动可旋转，双指可缩放。展开后伸开手掌或轻触场景会扰动附近粒子。
4. 「收回」缩小模型，「重置锚点」重新定位，红色圆点开始录制。停止后预览、下载或通过浏览器支持的系统分享面板分享。

如果模型贴得很近，后退一点并保持定位卡在画面内。丢失跟踪时慢慢把完整定位卡移回画面。自然图像定位在调试面板里，输入照片只在浏览器内提取特征，并需要可测量宽度的平面原件。

## Mac 上的命令

```bash
cd /Users/cx/Documents/ChatGPT/arphoto/spatial-photo
./scripts/bootstrap.sh
./scripts/start.sh
./scripts/doctor.sh
./scripts/test.sh
./scripts/benchmark.sh
./scripts/stop.sh
```

首次安装会下载约 2.7 GB 的官方权重。应用地址、证书入口和二维码由 `start.sh` 输出，局域网地址以当次输出为准。若切换了 Wi‑Fi，先停再起。`doctor.sh` 会验证当前证书、局域网健康接口、资源 MIME 和 MPS。手机健康检查入口为同一域名下的 `/diagnostics`。

本项目用于个人本地研究和技术演示。见 [架构与上游许可](ARCHITECTURE.md) 和 [验证结果](TEST_REPORT.md)。
