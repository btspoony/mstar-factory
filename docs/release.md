# 发布手册

本文说明 Morning Star Factory 桌面应用的 macOS 发布流程、资产格式、签名与公证凭据、Tag 门禁、本地验证以及操作员边界。事实来源为 `.github/workflows/release.yml`、`.github/workflows/macos.yml`、`.github/workflows/ci.yml`、`apps/desktop/nsh.json`、`packages/hub/src/release-lock.json` 与 `tests/release/`。返回项目入口见 [README.md](../README.md)，原生更新协调器细节见 [apps/desktop/README.md](../apps/desktop/README.md)。

## 工作流分工与产物形态

桌面应用以签名的完整应用包形式分发。三个工作流各司其职：

- `.github/workflows/release.yml` 仅在推送 `v*` 标签时触发，并在脚本内进一步要求标签符合 `v<semver>`；它负责完整打包、签名、公证、差分生成、清单签名与 GitHub Release 发布。Pull Request 不会进入此工作流。
- `.github/workflows/macos.yml` 通过手动触发（`workflow_dispatch`）或每日 UTC `02:17` 定时任务（cron 表达式 `"17 2 * * *"`）运行，权限为 `contents: read`，并发组为 `macos-${{ github.ref }}` 且 `cancel-in-progress: false`。它在 `macos-15` runner 上运行 macOS 宿主测试（`nsh test App.test.tsx --target macos`）、`updater-native` 的 `cargo test` 与 `pnpm e2e`，并由 `package` job 执行 ad-hoc 签名打包（`nsh package --target macos --sign -`）、构建并拷贝 `mstar-factory-mind`、ad-hoc 重签（`codesign --force --deep --sign -`）、严格 2-Mach-O 白名单的包合规与归档检查，最后上传名为 `mstar-desktop-macos` 的构建产物（`mstar-desktop-macos.zip`）。
- `.github/workflows/ci.yml` 在 `main` 分支推送和 Pull Request 上运行，所有 job 均为 `ubuntu-latest`（`verify` 与 `release-gates`），权限为 `contents: read`。Pull Request CI 只执行无头测试、类型检查、Rust/Hub/Node 测试、lint 与发布门禁脚本验证，从不打包、签名、公证或发布应用。

客户端从 GitHub 仓库 `btspoony/mstar-factory`（`apps/desktop/nsh.json` 的 `updater.github`）获取更新，使用 `apps/desktop/keys/update.pub` 对应的公钥验证 `latest.json`；该公钥内容必须与 `nsh.json` 中的 `updater.publicKey` 完全一致。清单中的 `version` 是更新器识别更新的唯一身份：NSH 的 `AppUpdate` 不暴露 build 号（`nsh.json` 中的 `build` 字段仅用于应用包构建），因此未提升 semver 版本号的发布会拒绝进入安装或不被视为一次更新。

每次发布上传到 GitHub Releases 的资产共四类：

| 资产 | 用途 |
| --- | --- |
| `<Name>-<version>-macos-aarch64.tar.gz`（Apple Silicon）或 `<Name>-<version>-macos-x86_64.tar.gz`（Intel） | 完成 staple 的整个 `.app` 归档（`Morning Star Factory.app`），安装时解压覆盖已安装应用；`<Name>` 由 `nsh.json` 的 `name` 将非字母数字字符替换为 `-` 得到（当前为 `Morning-Star-Factory`） |
| `<Name>-<version>-macos-aarch64.from-<previous>.patch`（Intel 为 `macos-x86_64`） | 从上一版本同平台归档生成的差分补丁（zstd 差分格式），文件名中的 `<previous>` 为不含 `v` 前缀的上一版本号（如 `.from-0.1.0.patch`） |
| `latest.json` | 已签名的更新清单：包含 `id`（`dev.42ch.mstar-factory`）、`version`、`notes`，以及按平台（`macos-aarch64` 或 `macos-x86_64`）列出的归档 `url`/`sha256`/`size` 和 `deltas` 差分条目（含 `from`、`base`、`url`、`sha256`、`size`、`result`） |
| `latest.json.sig` | `latest.json` 的分离 Ed25519 签名（base64 文本，解码后为 64 字节签名） |

签名验证针对的是 `nsh-updater-manifest\0`（末尾含一个 NUL 字节）拼接 `latest.json` 原始字节后的帧数据，而不是裸清单字节；这一上下文前缀使签名不能被重放到同一密钥签名的其他对象上。`deltas` 中的 `base` 与 `result` 是补丁前后安装目录树的摘要，不是压缩归档文件的 SHA-256。

## GitHub Secret 及隔离作用域

以下六组 Secret 中，公证凭据二选一（使用已配置的钥匙串 profile 或 Apple ID 三元组），其余四个固定 Secret 必须全部配置。工作流在任何打包之前执行失败关闭检查，并在缺项时以非零状态退出。

| Secret | 值与作用域 |
| --- | --- |
| `MSTAR_UPDATE_SECRET` | `.mstar/secrets/update.secret` 文件内容，即与 `apps/desktop/keys/update.pub` 配对的 base64 Ed25519 私钥；仅在缺失 Secret 检查（`Fail closed on missing secrets`）与生成签名清单（`Generate the signed manifest and the differential patch`）两个步骤注入环境变量：前者只校验非空，后者写入 `$RUNNER_TEMP/update.secret`（`umask 077`）供 `nsh update-manifest --key` 使用，用完立即删除 |
| `APPLE_CERTIFICATE_BASE64` | base64 编码的 Developer ID Application 证书（`.p12`）；仅在缺失 Secret 检查与「导入证书」步骤注入 |
| `APPLE_CERTIFICATE_PASSWORD` | `.p12` 证书的密码；仅在缺失 Secret 检查与「导入证书」步骤注入 |
| `APPLE_SIGNING_IDENTITY` | 签名身份名称，例如 `Developer ID Application: Example (TEAMID)`；在缺失 Secret 检查、导入证书身份核对与「打包、签名、公证」步骤注入 |
| `APPLE_NOTARY_KEYCHAIN_PROFILE` | runner 上已通过 `xcrun notarytool store-credentials` 预配置的钥匙串 profile 名称（仅适用于自建 runner，GitHub-hosted runner 没有预置 profile）；仅在「准备公证凭据」步骤注入 |
| `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` | 备选的公证路线三元组：workflow 在临时钥匙串中用这三项调用 `xcrun notarytool store-credentials` 创建本次运行专用的临时 profile；仅在「准备公证凭据」步骤注入，且仅在 `APPLE_NOTARY_KEYCHAIN_PROFILE` 为空时启用 |

安全隔离规则由 workflow 结构强制保证：

- job 级 `env` 只包含 `GH_TOKEN: ${{ github.token }}`（job 权限为 `contents: write`），所有签名与公证 Secret 只挂载到消费它们的单个 step 的 `env` 中，checkout、环境安装与 `pnpm install` 进程继承不到签名材料，任何依赖安装脚本都读不到私钥或证书密码。
- 依赖安装（`pnpm install --frozen-lockfile`）和本地发布测试（`tsc` 与 `vitest`）全部在证书导入之前执行，因此没有任何安装脚本或测试进程与已解锁的签名私钥或临时钥匙串并发运行。
- 更新密钥对使用 `nsh keygen <输出前缀>` 生成（产出 `.pub` 与 `.secret` 文件，格式自 NSH `0.9.0` 起沿用）。仓库中只提交 `.pub`（`apps/desktop/keys/update.pub`）；`.secret` 离线保管，仅把其内容粘贴到 GitHub Secret `MSTAR_UPDATE_SECRET`。绝不打印或复制真实私钥；`tests/release/update-manifest.test.ts` 每次运行都会自行生成一次性测试密钥。

## Tag 发布流程与门禁顺序

1. **统一三处版本号并推送 Tag**：先将 `apps/desktop/nsh.json` 的 `version` 与 `packages/hub/src/release-lock.json` 的 `appVersion` 改为目标版本（例如 `0.2.0`），提交代码后推送 Tag：`git tag v0.2.0 && git push origin v0.2.0`。Tag 版本号、清单 `version` 与内嵌 `release-lock.json` 的 `appVersion` 必须完全相同，否则工作流在构建前停止；签名后的应用界面显示的是其内嵌 lock 中的版本。
2. **运行环境与 Tag/版本门禁**：job 运行在 `macos-15`（超时 90 分钟），checkout 开启 `lfs: true`（确保 Dock 图标 `app-icon.png` 是真实 PNG 字节而非 LFS 指针）和 `fetch-depth: 0`（上一 Tag 用于差分基准与更新说明范围），安装 pnpm `12.21.0`、Node `24.22.3`，并通过本地复合 action `./.github/actions/install-nsh` 安装固定版本 `v0.12.0`（`build-kind: release`，下载时校验 `.sha256` 并核对 `nsh -V` 版本）。随后先执行失败关闭的固定 Secret 检查，再执行「Read and check the release version」步骤：要求 Tag 匹配 `v[0-9]*` 并通过严格 semver 解析（拒绝空预发布标识符段和多位数字的前导零）；用 `gh release list --exclude-drafts --limit 20` 获取已发布 Release（排除 draft，并在候选中跳过当前 Tag 以支持重试），若 `gh release list` 调用失败立即报错退出（绝不把查询失败当作首次发布）；通过内嵌 Node 脚本比较 semver，若当前 Tag 版本小于或等于最近一个已发布版本则失败退出；最后核对 `nsh.json` 与 `release-lock.json` 的版本均等于 Tag 去掉 `v` 后的值，并将 `TAG`、`VERSION`、可选的 `PREV_TAG` 写入 `GITHUB_ENV`。
3. **安装依赖并在解锁签名材料前跑本地测试**：执行 `pnpm install --frozen-lockfile`，然后运行 `pnpm exec tsc --noEmit -p tests/release` 和 `pnpm exec vitest run tests/release`。任一项失败则任务终止，尚未导入证书或解锁钥匙串。
4. **导入证书与准备公证凭据**：「Import the Developer ID certificate」步骤在首个可能失败的命令之前，先把 `MSTAR_KEYCHAIN`（`$RUNNER_TEMP/mstar-release.keychain-db`）和 `MSTAR_CERT`（`$RUNNER_TEMP/developer-id.p12`）路径写入 `GITHUB_ENV`，保证后续清理步骤在任何失败分支下都能找到目标。随后以 `umask 077` 解码 `.p12`，创建带随机密码（`uuidgen`）的临时钥匙串（超时设置 3600 秒并解锁），导入证书并设置 `security set-key-partition-list` 允许 `apple-tool:`、`apple:`、`codesign:` 访问，将其加入用户钥匙串搜索列表并设为默认钥匙串，立即删除 `.p12` 文件，最后用 `security find-identity -v -p codesigning` 校验钥匙串内身份匹配 `APPLE_SIGNING_IDENTITY`（不匹配则失败退出）。「Prepare notarization credentials」步骤若发现 `APPLE_NOTARY_KEYCHAIN_PROFILE` 非空，则直接设置 `APPLE_NOTARY_PROFILE` 环境变量；否则要求 `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` 三项齐全，在临时钥匙串中创建名为 `mstar-notary-$GITHUB_RUN_ID` 的 profile 并导出 `APPLE_NOTARY_PROFILE`。
5. **打包、构建伴生二进制、重签、公证、staple 与包合规检查**：打包前再次用 `file apps/desktop/assets/app-icon.png` 确认图标为 `PNG image data`。执行 `(cd apps/desktop && nsh package --target macos --app-version "$VERSION" --sign "$APPLE_SIGNING_IDENTITY")` 生成 `apps/desktop/.nsh/out/Morning Star Factory.app`，核对存在该目录、`Info.plist` 的 `CFBundleShortVersionString` 等于 `VERSION`、`CFBundleIconFile` 为 `AppIcon` 且 `Contents/Resources/AppIcon.icns` 存在。随后执行 `cargo build --release --manifest-path apps/desktop/ext/mstar-factory-mind/Cargo.toml` 构建伴生 stdio MCP 二进制，并把 `apps/desktop/ext/mstar-factory-mind/target/release/mstar-factory-mind` 拷贝到 `apps/desktop/.nsh/out/Morning Star Factory.app/Contents/MacOS/mstar-factory-mind`，再使用 `codesign --force --deep --options runtime --timestamp --sign` 将主程序与伴生二进制随 `.app` 一起开启 hardened runtime 与时间戳重签，并用 `codesign --verify --deep --strict` 校验签名、确认签名信息含 `(runtime)`。通过 `ditto -c -k --keepParent` 打成临时 zip 并用 `xcrun notarytool submit --keychain-profile ... --wait` 提交公证，`status` 必须为 `Accepted`（否则打印结果并失败退出），随后删除 zip 与结果 JSON，执行 `xcrun stapler staple` 与 `xcrun stapler validate`，并要求 `spctl -a -vvv -t exec` 通过。之后运行包合规检查脚本，断言：`LSMinimumSystemVersion` 为 `14.0`、`CFBundleIdentifier` 为 `dev.42ch.mstar-factory`；整个 bundle 的 Mach-O 严格匹配 2 项白名单 `{Contents/MacOS/MorningStarFactory, Contents/MacOS/mstar-factory-mind}`（不内嵌 Node、`dsh` 或 `hc` 二进制）；`nsh/bundle.nshc` 包含 DesignMe MIT 许可声明字节；`Contents/Resources/nsh/capabilities.json` 中 `application` 为 `true`、`windows.kinds` 为 `["normal", "overlay"]` 且 `overlay` 为 `true`，`process` 严格等于 `{"execute": [], "exit": false, "env": []}`，`fs` 严格等于 `{"read": ["${dataDir}"], "write": ["${dataDir}"]}`，`network` 严格等于 `{"hosts": [], "http": []}`。合规检查位于归档之前，任何不符都在生成发布资产前终止。
6. **归档 staple 包并生成签名清单与差分**：按 `uname -m` 映射平台（`arm64` 映射为 `aarch64`，其他映射为 `x86_64`），平台字符串 `PLATFORM` 为 `macos-aarch64` 或 `macos-x86_64`。使用 `COPYFILE_DISABLE=1 tar -czf` 将 stapled `.app` 打包到 `release-assets/<Name>-<version>-<PLATFORM>.tar.gz`，并导出 `ARCHIVE` 与 `PLATFORM` 环境变量。若存在 `PREV_TAG`，先查询上一 Release 的资产列表（查询失败即报错退出）并选择同平台差分基准（Apple Silicon 上支持旧名回退，详见下文「操作员边界与兼容回退」），下载到 `previous/` 目录；随后根据 `git log --pretty='- %s' "$PREV_TAG..$TAG"`（首次发布取 `git log --pretty='- %s' -20 "$TAG"`，为空则写入 `- $TAG`）生成 `release-notes.md`。最后写入 `$RUNNER_TEMP/update.secret` 私钥文件并调用 `nsh update-manifest`，完成后立即删除私钥文件，并断言 `release-assets/latest.json` 与 `release-assets/latest.json.sig` 非空。
7. **公钥一致性核对与 draft 暂存上传**：在发布前运行 Node 验证脚本：先断言 `apps/desktop/nsh.json` 的 `updater.publicKey` 与 `apps/desktop/keys/update.pub` 去空白后的字符串完全一致（客户端信任的是 `updater.publicKey`，两者不一致会在任何资产发布前失败退出）；再用该公钥（补 DER SPKI 头 `302a300506032b6570032100`）对 `nsh-updater-manifest\0` 帧字节验证 base64 解码后的 64 字节签名。「Publish the release assets」步骤先检查 `ARCHIVE`（整包）、`latest.json` 和 `latest.json.sig` 三个文件在 `release-assets/` 下非空（首次发布时 `release-assets/*` 只含这三项）；查询 Tag 对应的 Release 状态：不存在则执行 `gh release create "$TAG" --draft --title "$TAG" --notes-file release-notes.md` 创建 draft，已是 draft 则直接复用（允许重试补齐或替换未完成 draft 的资产），若已正式发布则拒绝替换其资产并失败退出（客户端可能已持有其签名清单与旧哈希，已发布 Release 的资产不可变）。接着执行 `gh release upload "$TAG" release-assets/* --clobber`，再读取 draft 的资产列表，逐一核对 `release-assets/` 中的每个文件名都在上传后的资产列表里，缺失即失败退出。
8. **串行化发布与移动 `latest` 前的二次门禁**：所有 Tag 共享同一个 concurrency group `release` 且 `cancel-in-progress: false`，发布任务跨 Tag 严格串行排队，绝不取消正在执行的发布运行。在把 draft 转为正式版之前，再次执行 `gh release list --exclude-drafts --limit 20` 拉取当前已发布列表（查询失败即报错退出），排除当前 Tag 后调用 `semver.mjs --newest` 检查是否存在版本大于等于当前 Tag 的已发布版本：若有，则以明确错误停止，使并发推送的旧版本运行在 `latest` 移动前停下，并把其 draft 留给操作员处理；若排队期间只有更高的 draft 出现，draft 不参与该列表，因此不会阻塞本次发布。只有全部检查通过后，才执行 `gh release edit "$TAG" --draft=false --latest` 一次性公开所有已就位的资产并设为 latest。

工作流最后的「Remove the temporary credentials and keychain」清理步骤带有 `if: always()`，无论前面步骤成功还是失败都会运行：删除 `$MSTAR_CERT`（若已导出）、`$RUNNER_TEMP/update.secret` 以及脚本临时文件，并在 `MSTAR_KEYCHAIN` 非空时执行 `security delete-keychain`（附加 `|| true` 容错）。因此失败运行不会残留临时钥匙串、证书文件或私钥文件。

## `nsh update-manifest` 参数与差分回退规则

发布工作流中调用清单生成命令的完整形式为：

```sh
nsh update-manifest "release-assets/$ARCHIVE" ${PREVIOUS[@]+"${PREVIOUS[@]}"} \
  --key "$KEY" --notes "$NOTES" --entry apps/desktop \
  --base-url "https://github.com/$GITHUB_REPOSITORY/releases/download/$TAG" \
  -o release-assets
```

参数含义与约束：

- 位置参数 `release-assets/$ARCHIVE`：本次发布的当前整包归档路径（可传多个平台归档，本工作流每次按 runner 平台传入当前一个）。
- `--previous <路径>`（数组 `PREVIOUS`）：上一版本同平台的整包归档路径。首次发布时 `PREV_TAG` 为空，`PREVIOUS` 数组为空，因此不传入 `--previous`，不生成差分补丁，清单中也不包含该平台的 `deltas` 条目。重试已存在的 Tag 时，`PREV_TAG` 计算会跳过该 Tag 自身，保持差分基准为上一个不同的已发布版本。
- `--key <路径>`：Ed25519 私钥文件路径（指向写入临时目录的 `update.secret`，不是 base64 字符串直传）。
- `--notes <路径>`：发布说明文件的路径（不是说明文本本身），工作流传入生成的 `release-notes.md`。
- `--entry apps/desktop`：被更新桌面包的入口目录，供工具读取包标识与平台信息。
- `--base-url https://github.com/<owner>/<repo>/releases/download/<TAG>`：把归档和差分补丁的下载 URL 固定到当前 Tag 的 `releases/download/<tag>` 地址下，使未来发布的新版本不会移动本次清单中引用的资源 URL。
- `-o release-assets`：输出目录，`latest.json`、`latest.json.sig` 及生成的 `.patch` 均写入该目录并一并上传。

客户端侧的差分回退由 NSH 更新器处理：当应用当前已安装的目录树摘要匹配清单中某个差分条目的 `base` 时，更新器下载该差分补丁；安装树不匹配（`base` 不一致）或差分应用失败时，回退到下载完整整包归档。差分路径的 `base`/`result` 对应目录树状态，确保半成品或不一致的本地目录不会被当作有效基座。

## 本地校验

清单与差分步骤以及工作流门禁脚本都可以在不访问网络、不创建 GitHub Release、不使用真实私钥的条件下在本地验证：

```sh
pnpm exec vitest run tests/release
pnpm exec tsc --noEmit -p tests/release
```

前置条件是 `PATH` 中有 `nsh 0.12.0`（可通过 `nsh -V` 确认）。Pull Request CI 的 `release-gates` job 在 `ubuntu-latest` 上把 NSH 固定为 `v0.12.0`（通过 `.github/actions/install-nsh` 安装并设置 `cache-builds: false` 以免写入桌面构建缓存），并原样运行上述两条命令；`release.yml` 也通过同一个 `install-nsh` action 固定 `v0.12.0`，因此门禁或格式回归会在 Pull Request 阶段暴露，而不用等到下一次推送 Tag。

两个测试文件覆盖的内容如下：

- `tests/release/update-manifest.test.ts` 构建两个极小的测试应用归档（`Morning-Star-Factory-0.1.0-...tar.gz` 与 `0.2.0` 版本），用 `nsh keygen` 生成一次性测试密钥对，带 `--previous` 调用真实的 `nsh update-manifest`；随后断言清单的 `id`（`dev.42ch.mstar-factory`）、`version`、`notes`、平台键仅为 `macos-aarch64`、归档的 URL/SHA-256/字节大小、差分项的 `from`/URL/SHA-256/字节大小，以及 `base` 与 `result` 为不同的目录树 SHA-256 摘要；最后用对应公钥验证 `nsh-updater-manifest\0` 帧字节的签名通过，而裸 `latest.json` 字节验证同一签名失败（证明上下文前缀生效）。
- `tests/release/release-workflow.test.ts` 从 `.github/workflows/release.yml` 提取各步骤的 `run` 脚本，在 `/bin/bash` 下配合替身 `gh`、`security` 以及临时 `RUNNER_TEMP`/`GITHUB_ENV` 实际执行，并核对各工作流固定的 Node 与 NSH 版本一致。覆盖的门禁场景包括：
  - Release 列表查询失败会让版本步骤失败而不是被当作首次发布；严格 semver 拒绝空预发布段与带前导零的数字标识符；`release-lock.json` 与 Tag 版本不一致会阻止构建；LFS 图标拉取与品牌 Dock 图标检查在位，签名各阶段顺序正确且 NSH 固定为指定版本。
  - 由其他密钥签名的清单验证失败；草稿版本号高于本次发布时不会作为差分基准，也不会阻塞正式发布。
  - 发布步骤先创建 draft 再上传资产，拒绝已正式发布的同名 Tag；当更新的版本已发布时，较旧的运行不能把 `latest` 往回移动。
  - 缺失固定 Secret 时失败关闭，签名 Secret 不出现在 job 级环境变量中；导入未开始、导入中途失败或身份核对失败时，最终 `always()` 清理步骤仍会删除证书与临时钥匙串。
  - 打包并拷贝伴生二进制后、归档前执行包合规检查：`.app/Contents/MacOS/` 的 Mach-O 必须严格匹配 2 项白名单 `{Contents/MacOS/<Info.plist CFBundleExecutable>, Contents/MacOS/mstar-factory-mind}`（当前主可执行文件为 `MorningStarFactory`），缺少伴生二进制、出现任何额外 Mach-O，或任一 Mach-O 路径/文件名命中 Node、`dsh`、`hc` 时都会失败退出；`.github/workflows/macos.yml` 的 `package` job 同样先 `nsh package`、再构建并拷贝 `mstar-factory-mind` 到 `.app/Contents/MacOS/`、用 `codesign --force --deep --sign -` ad-hoc 重签，再执行相同的 2-Mach-O 白名单检查。归档名与平台键符合更新器的 `macos-<arch>` 命名（而非 `uname -m` 的 `arm64`）；正确从上一 Release 资产列表中挑选匹配归档并把旧 `macos-arm64` 名归一化为 `macos-aarch64`；上一 Release 资产无法列出或没有任何模式匹配时，差分生成步骤以明确错误失败退出。

## 操作员步骤与边界

- **线上行为的验收范围**：创建线上 GitHub Release、真实 Apple 公证结果以及有效的 Developer ID 身份属于操作员侧环境行为。仓库的自动化开发验收覆盖工作流脚本的静态与替身执行验证、本地清单/差分生成与验签，并不证明 Apple 公证服务的实际裁决或线上用户下载安装流程的成功。
- **公证凭据选择**：GitHub-hosted 的 `macos-15` runner 没有预先配置的 `notarytool` 钥匙串 profile，因此在这类 runner 上发布必须设置 `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD` 和 `APPLE_TEAM_ID` 三项。只有已经在目标 runner 上执行过 `xcrun notarytool store-credentials` 的自建 runner 才应设置 `APPLE_NOTARY_KEYCHAIN_PROFILE`；若两者同时设置，工作流优先使用 `APPLE_NOTARY_KEYCHAIN_PROFILE`。
- **首次发布无差分**：仓库的首个 Release 没有上一归档可下载，不生成 `.patch` 文件，`latest.json` 也不包含差分条目，客户端直接下载整包。
- **Runner 平台对应关系**：工作流按执行 runner 的本机架构构建（Apple Silicon runner 上 `uname -m` 为 `arm64`，产物平台名为 `macos-aarch64`；Intel runner 上为 `macos-x86_64`），并且只从上一 Release 中选择同平台的归档作为差分基准。`macos.yml` 中的 ad-hoc 打包不会发布 Release，也不会上传 `latest.json`。
- **Apple Silicon 旧资产名兼容回退**：Apple Silicon 查找上一 Release 归档时，优先匹配 `*-macos-aarch64.tar.gz`，找不到时再按顺序尝试 `*-macos-arm64.tar.gz`（发布早期资产使用的旧平台命名）。下载旧命名的归档后，工作流先把文件名重命名为对应的 `*-macos-aarch64.tar.gz` 再传给 `nsh update-manifest --previous`，因为 `nsh` 从文件名读取差分平台标识；这样旧资产名仍能正常生成 `macos-aarch64` 平台的差分。如果 `gh release view` 列出上一 Release 资产失败（错误信息会原样输出到日志），或按顺序匹配不到任何一种归档模式，「Generate the signed manifest and the differential patch」步骤会以带具体原因的错误失败退出，绝不静默跳过签名清单或退回使用错误平台归档。

发布操作前建议先手动运行[本地校验](#本地校验)中的两条命令，并确认 `apps/desktop/nsh.json`、`packages/hub/src/release-lock.json` 与计划推送的 Tag 三者版本完全一致。
