# easy-score

<img src="public/easy-score.svg" alt="easy-score" width="120" />

网页版五线谱识别与播放器。可识别 PDF、PNG 和 JPEG 印刷乐谱，也可直接导入 MusicXML；使用 OpenSheetMusicDisplay 显示五线谱，并通过 Web Audio 播放钢琴或萨克斯音色。

当前稳定版本：[1.0.4](https://github.com/jianqiao0313/easy-score/releases/tag/v1.0.4)。Docker 标签 `1.0.4` 对应此版本，`latest` 跟随 `main` 的最新构建。

## 使用 Docker 启动

镜像已发布到 [Docker Hub](https://hub.docker.com/r/jianqiao0313/easy-score)，包含完整识谱引擎和音色，无需额外安装 Java 或 Audiveris。

```sh
docker run -d --name easy-score -p 127.0.0.1:4173:4173 -v easy-score-data:/data jianqiao0313/easy-score:1.0.4
```

打开 [http://localhost:4173](http://localhost:4173)。导入的原文件、识别或解析结果以及历史记录保存在 `easy-score-data` 数据卷中；更新镜像时保留该卷即可。

上面的单行命令适用于 x86_64 / amd64 主机。Apple Silicon 或其他 ARM 主机需在镜像名前加 `--platform linux/amd64`，并使用支持模拟运行的 Docker 环境。需要自动重启时，可再加 `--restart unless-stopped`。

默认端口只允许本机访问。需要远程访问时，可通过反向代理提供服务。

更新镜像时，将拉取和启动命令中的标签统一设置为目标版本（以下以 `1.0.4` 为例），并继续使用原数据卷：

```sh
docker pull jianqiao0313/easy-score:1.0.4
docker stop easy-score
docker rm easy-score
# 再次执行上面的 docker run 命令，继续使用原数据卷。
```

从源码构建镜像：

```sh
git clone https://github.com/jianqiao0313/easy-score.git
cd easy-score
docker compose up -d --build
```

也可以使用 `./scripts/docker-build.sh` 单独构建本地镜像。要在源码构建的镜像中启用管理功能，请先在运行环境中设置 `ADMIN_PASSWORD`。Compose 会自动传入该变量，手动运行本地镜像时在 `docker run` 的镜像名前添加 `-e ADMIN_PASSWORD`。

## 如何使用

1. 导入 PDF、PNG 或 JPEG 印刷五线谱并等待 OMR 识别，或导入 `.musicxml`、`.xml`、`.mxl` 文件直接解析播放。每个文件最大 50 MB；支持常用制谱软件导出的 `score-partwise` MusicXML。
2. 成功导入的所有格式都会自动加入左侧“历史乐谱”，按导入时间倒序显示；点击即可重新打开和播放。PDF 与图片还可切换查看原谱，无需重复识别。
3. 选择 Salamander 三角钢琴或萨克斯。首次使用默认钢琴，以后优先读取浏览器保存的选择。播放器按乐谱音高按需加载独立采样文件；萨克斯保留自然录音变化，长音使用离线生成的循环点。音域外的音符仅在距最近根音不超过 12 个半音时移调；超过该范围或个别采样加载、解码失败时，仅受影响的音符使用合成音色，界面会提示，其余音符继续使用录音。
4. 设置每行显示的小节数。默认“自动”会根据可用宽度自然排版并随窗口调整；手动选择 1–8 小节会固定每行数量和音符区域宽度，行首谱号、调号和拍号另留空间，最后一行不会拉伸。设置保存在当前浏览器的 `localStorage` 中。
5. 点击播放，可暂停、跳到上一小节或下一小节、拖动进度条，也可调整速度、音量和节拍器。
6. 对照原始 PDF 或图片，或导出 MusicXML 到制谱软件继续校对。

从当前源码运行时，点击历史乐谱会得到带有 `?score=乐谱ID` 的地址。复制地址即可在同一服务上直接打开这份乐谱，浏览器的前进和后退也可以切换乐谱。历史按上传文件的内容去重，文件改名后再次上传仍沿用原记录。同名但内容不同的文件会分别保留。

访客可以导入和播放。启动服务前设置环境变量 `ADMIN_PASSWORD` 后，可从右上角「乐谱管理」登录，为历史乐谱改名或删除。改名保留乐谱链接和原文件名。确认删除后，该乐谱及其历史重复记录的链接一并失效。未设置密码时，管理功能关闭。

历史乐谱读取服务端本地数据目录中的记录（开发环境为 `.local/jobs`，Docker 为 `/data/jobs`），PDF、图片和 MusicXML 导入成功后都会保留。刷新页面、换浏览器或重启服务后仍可使用；保留 Docker 数据卷即可保留历史。导入失败或文件缺失的记录不会出现在列表中。

打开谱面时才加载排版引擎。切换历史乐谱或导入新文件会取消前一份任务在浏览器中的请求和轮询，服务端已受理的识别任务继续处理并保留结果。调整排版失败时会保留原谱面及播放状态，并恢复原来的布局选项。

PDF 与图片识别在你部署的服务器上运行。OMR 可能产生错音、漏音和节奏错误，清晰的印刷谱效果更好；手写谱和复杂排版可能无法正确识别。MusicXML 导入不经过 OMR，目前面向常用制谱软件导出的 `score-partwise` 文档，不承诺覆盖 MusicXML 的全部格式与扩展。萨克斯选项只改变音色，不会自动移调乐谱。音色采样随应用提供，加载失败时会提示并使用合成音色。

1.0.3 的识谱预处理：PDF 使用 Poppler 按 350 DPI 渲染，已经高于 300 DPI；低分辨率图片使用本地 Pillow 的 Lanczos 重采样生成 300 DPI 识别副本，同时校正图片方向、将透明背景转为白底。原文件仍完整保留。缺少可靠 DPI 时按 A4 300 DPI 的约 3508 像素长边估算，并给出提示；已有足够像素的图片不会盲目放大。放大最多 4.5 倍，新生成的图片识别副本受 5000 像素长边和 2000 万像素限制；原图本身超过此上限时会跳过图片预处理、提示并使用原图识别，不对原图降采样。插值只能改善输入尺度，不能恢复原图丢失的细节，也不保证每份谱子的准确率都会提高。

## 本地开发

需要 Node.js 22.12 或更高版本，建议使用 Node.js 24。

上传先流式写入临时文件，通过校验后移入任务目录。同一服务进程最多同时接收和校验两个上传，额外请求返回 `503` 和 `Retry-After: 1`，稍后可重试；识谱引擎仍串行处理任务。每个任务的读取或保存失败会独立处理，避免阻塞后续队列。

```sh
npm ci
npm run dev
```

开发地址为 [http://127.0.0.1:4173](http://127.0.0.1:4173)，同一个服务提供前端和 API。

PDF 与图片识别还需要 Audiveris。Apple Silicon macOS 可以运行：

```sh
./scripts/setup-omr.sh
```

脚本将 Audiveris 及英文 OCR 模型安装到 `.local/omr`，Audiveris 自带 Java。其他平台可自行安装 Audiveris，通过 `AUDIVERIS_BIN` 和 `TESSDATA_PREFIX` 指定路径，或使用 Docker。

安装 Poppler（`pdftoppm`）、Python 3 和 Pillow 可启用 350 DPI PDF 渲染、300 DPI 图片预处理及多页 TIFF 转换。Docker 已包含这些工具；本地可用 `python3 -m pip install Pillow` 安装 Pillow，或使用系统包管理器。`PYTHON_BIN` 应指向安装了 Pillow 的 Python；自动化测试也需要此依赖。缺少工具或预处理失败时会提示，并回退到原图识别或 Audiveris 原生 300 DPI PDF 处理。

```sh
npm test          # 自动化测试
npm run build     # 构建前端到 dist/
npm start         # 运行生产服务，需要先构建

# 服务启动后，用自己的 PDF 验证完整识谱流程：
node scripts/verify-live.mjs /path/to/score.pdf
```

## 配置与项目说明

| 环境变量 | 说明 |
| --- | --- |
| `HOST` / `PORT` | 本地默认 `127.0.0.1:4173`；镜像内监听 `0.0.0.0:4173` |
| `ADMIN_PASSWORD` | 当前源码版本的超级管理员密码，从服务端环境读取。使用本仓库 Compose 配置时，可通过同名环境变量传入 |
| `DATA_DIR` | 数据目录，本地默认 `.local`，镜像内为 `/data` |
| `AUDIVERIS_BIN` | Audiveris 可执行文件路径 |
| `TESSDATA_PREFIX` | 完整英文 OCR 模型目录，需支持传统识别，不能仅含 LSTM 模型 |
| `POPPLER_BIN` / `PYTHON_BIN` | 默认从 PATH 查找 `pdftoppm` / `python3` |
| `OMR_TIMEOUT_MS` | 每个识别处理阶段的超时，默认 `600000` 毫秒 |

- `server/`：上传接口、导入历史、PDF/图片识别任务和 MusicXML 直接解析。
- `src/`：MusicXML 时间轴解析、音频播放、五线谱排版及界面交互。
- `public/fonts/`：随应用分发的思源黑体可变字体与 OFL 许可。
- `public/soundfonts/`：钢琴与萨克斯采样。
- `tests/`：解析、播放、偏好设置和服务测试。
- `Dockerfile`、`compose.yaml`、`docker/`：镜像构建、运行配置和容器识谱验证。

推送到 `main` 后，[GitHub Actions](https://github.com/jianqiao0313/easy-score/actions) 自动测试、构建并验证容器，再发布 `latest` 和 `sha-完整提交号` 镜像。版本标签 `v1.2.3` 会发布 `1.2.3` 和 `1.2` 标签；Pull Request 只验证，不发布。Fork 后若需发布到自己的 Docker Hub，请配置仓库变量 `DOCKERHUB_USERNAME` 和 Secret `DOCKERHUB_TOKEN`（镜像写入权限）。

Docker Hub 说明页同步使用单独的可选 Secret `DOCKERHUB_DESCRIPTION_TOKEN`。该接口需要仓库管理权限；使用 PAT 时需 `read/write/delete` 范围，只有镜像写入权限的 Token 会返回 `403`。配置后，版本标签发布会同步 `docker/README.md` 并读取公开正文核验；未配置时会明确提示跳过说明页，镜像仍正常发布。无需为镜像推送扩大 Token 权限。

## 开源协议与第三方组件

easy-score 自有代码与文档采用 [MIT License](LICENSE)，允许使用、修改、分发和商业使用，分发时需保留版权声明与许可证。此授权不替代第三方代码、音色、字体及用户上传乐谱各自的许可证，也不表示整个 Docker 镜像都是 MIT。

第三方依赖并非全部为 MIT：OpenSheetMusicDisplay 2.1.2 为 BSD-3-Clause；Audiveris 5.11.0 为 AGPL-3.0；镜像中的 Poppler 使用 GPL。Salamander 钢琴和 tonejs-instruments 萨克斯采样均采用 CC BY 3.0 Unported；萨克斯上游来源表仅记录 Karoryfer，未确认具体演奏者或是否为中音萨克斯。思源黑体使用 SIL OFL 1.1，以上资源均需保留相应署名和许可。JSZip 3.10.1 提供 MIT / GPL 双许可，本项目选择 MIT；Pako 1.0.11 需同时遵守 MIT 与 Zlib。

具体版本、商业使用与再分发要求、尚需核实的镜像源码范围，见 [第三方许可证核查](THIRD_PARTY_NOTICES.md)；所有 npm 锁定依赖见 [版本与许可证清单](docs/DEPENDENCY_LICENSES.md)。应用随附 [npm 许可证正文](public/third-party-licenses.txt) 与 [音色及字形声明](public/asset-licenses.txt)，构建后可通过 `/third-party-licenses.txt` 与 `/asset-licenses.txt` 获取。

升级依赖后执行 `node scripts/license-report.mjs` 更新清单，并人工复核许可变化；CI 用 `node scripts/license-report.mjs --check` 检查清单是否与锁文件一致。清单检查不能替代对捆绑代码、音色和镜像系统组件的核查。
