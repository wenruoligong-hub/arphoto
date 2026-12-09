# 模型评估与部署

## 选型

| 模型 | 输入和计算环境 | 输出与许可 |
| --- | --- | --- |
| Apple SHARP | 透视单图。本机 Python 3.13.11、PyTorch 2.8.0、MPS，CPU 可回退。官方权重约 2.7 GB | Apple 的原始 PLY，以预测米制记录。代码许可和模型科研许可分别适用，模型许可排除产品开发和商业用途。[代码与权重来源](https://github.com/apple-aiml-research/ml-sharp) |
| Insta360 UniSHARP | 透视、广角自动分类、2:1 等距柱状全景。官方测试环境为 Python 3.12、PyTorch 2.8、torchvision 0.23、gsplat 1.5.3。UniK3D 负责预测射线，鱼眼渲染需要 3DGEER CUDA。官方 CLI 即使选 CPU，也会调用 CUDA 栅格化生成预览，当前通过 Linux CUDA 服务接入 | 官方 `--save-ply`，预测尺度用原值。代码和约 4.73 GB 权重均为 CC BY-NC 4.0。[官方代码](https://github.com/Insta360-Research-Team/UniSHARP/tree/5263322553d3e6eff405976dc900bc5de36b7ba8) · [官方权重](https://huggingface.co/Insta360-Research/Unisharp/tree/d6abdc089a490eeafecef73833d22952fbc516b1) |
| FlashWorld | 本项目接普通透视单图。官方 Python 依赖包括 PyTorch 2.6.0、torchvision 0.21、Triton 3.2，CUDA 运行，gsplat 和 diffusers 按官方提交锁定。上游 A800 报告默认约 51 GB 显存，CPU offload 配置约 30 / 24 / 9 GB，最低显存配置约 10 分钟 | 官方 CLI PLY。Mac 接收转换后的相机相对尺度文件，尺寸由生成轨迹定义。代码 Apache 2.0，权重 CC BY-NC-SA 4.0。[官方代码](https://github.com/imlixinyang/FlashWorld/tree/424db4487de308a39e5137afbe85e7568a96193f) · [官方权重](https://huggingface.co/imlixinyang/FlashWorld) |
| World Labs Marble | 托管的透视单图与全景 API，使用已有账号的 API 密钥及余额。2026-12-08 停止购买 API 积分，2027-01-08 停止 API 和新世界生成 | 官方返回全量 SPZ 与米制缩放、地面偏移。模型权重由托管方管理，输出按服务条款使用。接入作为短期兼容路径。[官方 API](https://docs.worldlabs.ai/api) · [SPZ 坐标](https://docs.worldlabs.ai/api/rendering-spz) · [停服安排](https://docs.worldlabs.ai/discontinuation) · [服务条款](https://worldlabs.ai/terms-of-service) |

单图移动产生的新视角缺少真实遮挡面观测。SHARP 分块增加可见面纹理采样，单图深度背景层延伸可见背景。需要验证家具背面和房间两侧时，可用同一房间的校准多视角。全景来源提供完整的原地观察方向。FlashWorld 和 Marble 可生成更远的视角，补出的内容仍需要人工验收。

## Linux CUDA 服务

同一台 Linux CUDA 机可以运行 API 进程和两个独立模型环境。准备驱动、CUDA PyTorch 和 CUDA 编译器后按下列顺序设置。模型权重与仓库目录存储在项目之外。

1. 按官方代码和权重链接的提交下载。分别创建 UniSHARP 的 Python 3.12 环境与 FlashWorld 的独立环境，在各自仓库内按官方 README 安装依赖。UniSHARP 需要单独获取官方 UniK3D。要运行鱼眼自动分类的广角图，递归获取 3DGEER 子模块并在 UniSHARP Python 环境构建 `3dgeer/submodules/geer-rasterizer` 下的 CUDA 扩展。普通透视和全景可以先单独验收。FlashWorld 官方权重文件名为 `model.ckpt`。
2. 在第三个轻量服务环境安装 `backend/cuda-requirements.txt`。在服务进程环境配置 `SPATIAL_CUDA_TOKEN`，至少 24 字符。每个模型用 `SPATIAL_UNISHARP_REPO`、`SPATIAL_UNISHARP_PYTHON`、`SPATIAL_UNISHARP_CHECKPOINT` 或相同后缀的 `SPATIAL_FLASHWORLD_*` 指定官方 checkout、对应解释器和权重绝对路径。
3. 从本项目根目录启动 `python -m uvicorn backend.cuda_worker:app --host 127.0.0.1 --port 9080 --workers 1`。用 HTTPS 反向代理接入 Mac，允许长连接和至少 30 MB 请求体。显存紧张时可设置 `SPATIAL_FLASHWORLD_OFFLOAD_T5=1`、`SPATIAL_FLASHWORLD_OFFLOAD_TRANSFORMER_DURING_VAE=1` 或 `SPATIAL_FLASHWORLD_OFFLOAD_VAE=1`，分别对应官方选项。
4. Mac 的本地 `.env` 中设置 `SPATIAL_CUDA_URL` 和同一个 `SPATIAL_CUDA_TOKEN`，重启服务。应用会检查 CUDA 服务声明的模型就绪状态。测试应先分别选择透视、广角、全景夹具，检查视角、颜色和尺度后再做横评。

这是项目自己的接口。鉴权的 `GET /v1/engines` 返回实际就绪的模型。鉴权的 `POST /v1/inference/{engine}?projection=perspective&fov=65` 接收归一化 JPEG，返回二进制 canonical PLY 和版本、预览焦距、尺度类型、相机模型及时间响应头。Worker 只允许固定模型标识和固定 CLI，临时目录随请求清理。模型场景尺度和 FlashWorld 默认水平视角 65° 均会记录或明确标记，FlashWorld 轨迹是一条固定的 16 帧短弧。单服务实例同时只处理一项 GPU 任务。

## Marble 兼容

Mac 的 `.env` 设置 `SPATIAL_MARBLE_KEY` 并重启后才会显示可用。后端按官方接口提交私有世界、轮询操作、拉取全量 SPZ，并按返回的 `metric_scale_factor` 与 `ground_plane_offset` 对中心和尺寸做转换。当前 API 未提供源图相机标定，本项目以预览视角打开生成世界。取消本地任务只停止本地下载与轮询，已经提交给 Marble 的请求由服务端执行并可能计费。
