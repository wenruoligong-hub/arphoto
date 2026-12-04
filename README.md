# Spatial Photo

用普通照片生成可在 Safari 里观察和互动的三维高斯场景。Mac 运行 Apple SHARP，拍摄端 Safari 从后置摄像头识别原照片和手势，并渲染 AR。场景库与重建服务运行在同一局域网 HTTPS 入口。

## 第一次在 iPhone 使用

1. 让 Mac 和 iPhone 连接同一个 Wi‑Fi。在 iPhone Safari 打开启动终端显示的 **iPhone CA** 地址，允许下载 Spatial Photo LAN CA 描述文件。也可以用 AirDrop 从本机发送 `data/tls/spatial-photo-ca.mobileconfig`。
2. 在「设置 → 已下载描述文件」安装。如果没有此入口，到「设置 → 通用 → VPN 与设备管理」打开 Spatial Photo LAN CA。
3. 在「设置 → 通用 → 关于本机 → 证书信任设置」启用刚安装的本地 CA 的完全信任。证书显示名称通常以 `mkcert` 开头。[Apple 的 iPhone 证书信任说明](https://support.apple.com/en-ie/102390)
4. 用 iPhone 相机扫描启动终端的项目二维码，或扫描 `data/connect/iphone-qr.png`。二维码打开 Safari 并完成配对。手动输入 HTTPS 地址时，可在网页的「连接 Mac」里填入终端显示的配对码。

首页的「山间静水 → 三维预览」可以马上试用。高清预览默认保留原模型的有效高斯。照片 AR 默认「极清 · 原始全量」，后台加载未压缩的 PLY 并切换，示例加载后显示 1,179,648 个高斯。3D 图层以设备屏幕像素比渲染，上限为 3 倍，摄像头请求 1080p，合成录制使用 1080p。自己的照片从「从相册选取照片」上传，重建完成后点「查看三维结果」。支持 JPG、PNG、WebP、HEIC/HEIF，默认每张 30 MB。

## 拍摄另一部手机上的照片 AR

1. 展示手机只需在系统相册里完整显示原照片，保持照片无遮挡、未裁切。
2. 在拍摄手机打开用这张照片生成的 Spatial Photo 场景，进入「三维预览 → 开启 AR」。允许后置摄像头和设备方向访问，先把整张照片拍进画面。
3. 看到「照片已识别」后就可以移开展示手机。捏合拇指和食指，粒子会从照片最后的位置聚到指尖。松开后，3D 高斯场景在实时取景中展开，边缘与实景渐变融合。也可以轻点一次聚拢粒子，再点一次展开场景。
4. 转动拍摄手机，或缓慢靠近、侧移，在实景中查看固定位置的高斯场景。实拍手部经过模型时会出现在前景，红色圆点可录下合成效果。「重置锚点」会重新寻找照片。

漫游时会自动从原模型后方显示补洞层，用原图附近背景的颜色和深度填补新露出的空洞。原始高斯和正面画质保留。照片里完全看不到的结构仍属于估算。

网页用方向传感器和摄像头里的环境纹理估算短距离移动。环境纹理不足时暂停更新位置，方向仍随手机转动。位置估算可能随移动累积误差。

拍摄端从原照片的纹理和亮度分布定位。如果识别困难，尽量拍全、减小屏幕反光，并适当靠近。默认按展示照片宽 6.5 厘米估算，可在拍摄端调试面板调整。定位卡的开发测试可从 `/diagnostics?anchor=card` 运行。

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
