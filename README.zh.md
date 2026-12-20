# dsh-worktree-board

给 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）用的右侧栏面板：看清一个仓库的
所有检出（主检出 + 各 worktree），并把当前会话切进其中一个。

它想解决的不是「把 worktree 列出来」，而是两个 `git worktree list` 加 `git status` 拼不出来
的问题：

- **这个检出相对基线，多了多少真实内容？** 不是「多几个提交」—— 提交可能是合并、revert，
  或者纯粹记账，内容一点没动。
- **屏幕上现在是什么？** 所有检出一屏看完，包括会话当前站在哪、哪些是脏的。

## 两个和常见工作树面板不一样的想法

### 一行 = 一份内容，不是一个提交

泳道图按 **tree 哈希** 分组，不按提交：

- 合并提交（`merge: main → agent/wt-3e460e`）是分支之间的记账，不是新内容。它**不占行**，
  只作为泳道之间的几何关系存在。
- 两个 tree 相同的提交就是同一份内容，**并进同一行**。被 revert 掉又改回来的那部分内容，
  会回到它原来所在的那一行。

于是这张图回答的是「这个仓库存在过哪几份不同的内容，它们之间是什么关系」—— 多 Agent 并行
干活的时候，这正是要看的问题。

### 领先 / 落后按内容算

`领先 / 落后` 是相对基线分支合并基点的文件与行数差（`git diff --shortstat base...HEAD`），
不是 `git rev-list --left-right --count`。把基线合回来但什么都没改的分支，**不算领先**；
一个改动很大的提交可能只有一条，却动了很多文件。

提交条数也还留着 —— 详情面板和模型工具都会报 —— 但摆在明面上的那个数是内容量。

## 面板上有什么

**上半是泳道图。** 每一份内容一行，按泳道着色，0 号泳道是主干。每条用到的泳道都会在整张图上
留一条淡竖线，所以分支离开某行又回来时也跟得下去。停在某一行上的检出会标出名字，点标签就把它
选成新建检出的起点。

**下半是检出行。** 每个检出一行两行字：名字 / 分支 / 领先 / 落后，然后是未提交的改动量，
干净就写「干净」。按钮：

| 按钮 | 做什么 |
|---|---|
| **进入** | 把会话的工作目录切到这个检出（走宿主 `workingDirectory.set`，和 Agent 的 `working_directory` 工具同一套实现，模型下一轮看到的 cwd 就是它） |
| **▶ 打开** | 只有 Minecraft 工程有：在这个检出里起客户端；跑着的时候变成「停止」 |
| **合并** | 把它合进主检出。弹窗里给快进 / 合并提交 / 变基三选一，每一格按预演结论点亮或点灰 |
| **✕** | 丢掉这个检出（先问一句；还占着运行中的实例时拒绝） |

没东西可合的时候不摆合并按钮 —— 摆一个永远点不动的按钮只会让人以为面板坏了。

## 合并这条路

合并是这里唯一带破坏性的动作，所以刻意做得很窄：

1. **先预演。** `git merge-tree --write-tree` 只算不写，先把合并结果和冲突集算出来。
2. **策略必须显式。** 快进、合并提交、变基，三选一。不会替 Agent 默认掉 —— 模型必须自己把
   `strategy` 传进来，人也得在弹窗里点一个。
3. **拒绝会说原因。** 「目标不是源的祖先」/「代码冲突」/「源检出不干净」/「私有设计文档冲突」
   —— 原因跟着拒绝一起走，而不是甩一个光秃秃的报错。

## 模型工具

面板是给人的，下面五个工具是给 Agent 的：让动 git 走一条被检查过的路，而不是自己敲命令。

| 工具 | 给出什么 |
|---|---|
| `worktree_list` | 所有检出：分支、路径、内容领先落后、脏不脏 |
| `worktree_status` | 单个检出的详情，外加改动的文件清单 |
| `worktree_merge_preview` | 合进主检出会怎样：内容差、冲突文件、什么挡住了它。只算不写 |
| `worktree_branch` | 查分支与标签，以及哪个检出占着它 |
| `worktree_merge` | 真正合并。`strategy` **必填**（`ff` / `merge` / `rebase`），先查冲突，有冲突就拒绝 |

工具里写死的护栏：

- **插件自己所在的仓库不许通过这些工具改** —— 工具不能被人改成后门。
- 只给「看」和「合」。建检出、丢检出这类破坏性操作留在面板上，由人来做。
- 判断「这条合不合并得成」用的是同一个纯函数（`src/merge.js` 的 `planStrategies`），面板和
  Agent 对同一件事的说法不可能打架。

## 私有设计文档

不少工程有一份 `design/` 目录，里面是只给作者看的私有笔记，不能进公开仓库。每个检出各有一份，
插件靠一个**内层 git 仓库**（默认 `.design-store`，分支 `design`）把它们对齐：

- 内层库里存着上一次大家认下来的状态。
- 合并检出时，私有文档做三方合并（base = 内层库 HEAD，ours = 主检出，theirs = 源检出）。
- 只有一边改了就取那一边；两边都改了才算冲突，不会偷偷挑一个。

目录名可配（`privateDocs` / `storeDir`），这套机制不只服务 `design` 这一个名字。

## Minecraft 工程和别的工程

插件会认出工程形态，然后按形态长出不同的东西：

| | Minecraft | 通用 |
|---|---|---|
| 认 `run/<实例>/`、构建产物 jar | 有 | — |
| 起 / 停客户端 | 有 | — |
| 共享资料目录（如 `Deprecated&References`） | 有 | — |
| 铺构建缓存（`.gradle`、`build/neoForm`） | 有 | — |
| 工作树面板、泳道图、合并、私有文档 | 有 | 有 |

形态自动认（`gradlew.bat` + `build.gradle`），也可以用 `profile: mc` / `profile: generic` 写死。

## 安装

```sh
dsh plugin --profile web add /absolute/path/to/dsh-worktree-board
```

没有构建步骤，也没有运行时依赖 —— `client.js` 直接给出去，`src/*.js` 跑在宿主上。
`@deepseek-ai/dsh-tools` 是可选的：宿主解析不到时，工具层退回内置的等价实现（对外形状一致），
而不是让整个插件树加载失败。

## 配置

写在 `cordis.patch.yml` 里：

```yaml
- insert:
    - id: worktree-board
      name: dsh-worktree-board
      config:
        repository: 'D:\path\to\repo'   # 主检出路径；留空 = 从会话当前目录向上找
        base: main                     # 基线分支；留空 = 自动挑 main → master
        profile: auto                  # auto | mc | generic
        privateDocs: design            # 私有文档目录（相对每个检出）
        storeDir: .design-store        # 这些文档的内层 git 库
        graphDepth: 30                 # 泳道图往回走多少个提交
        syncIgnored: false             # 合并时是否连 .gitignore 掉的文件一起同步
```

## 安全边界

- 每个路由先过宿主的路由准入（`ctx.connection.requestRejection`）：Host/Origin 栅栏加浏览器登录态，
  和组合里自带路由的插件用的是同一道门。
- 面板 API 只接受回环页（`127.0.0.1`、`localhost`、`[::1]`）的请求：要落在宿主预期的端口上，
  带自定义请求头，`Origin` 还得对得上。别的网页借不了这条道。回环门禁是第二层，也是组合没有
  `connection` 服务（DSH < 0.2.2-rc.3）时的兜底。
- 请求必须是 `application/json`，且有大小上限。
- 「进入」只允许切到**本仓库已登记的检出**，不接受任意路径。
- 插件不改构建文件、不改工程源码。它的写操作只有：切会话目录、建检出、合并、维护私有文档库。
- 会话没在运行时，切目录会失败并如实报错，不会假装成功。

## 开发

```sh
git clone https://github.com/catoxide/dsh-worktree-board.git
cd dsh-worktree-board
node --test
```

同样没有构建步骤。测试覆盖泳道图的几何、合并策略的判断、私有文档的三方合并、显示名规则、
工程形态识别、工具契约，以及面板的无头渲染（`node:vm` + 一套最小 React 替身），确认面板还
渲染得出来、该显示的都显示了。

| 路径 | 干什么 |
|---|---|
| `index.js` | 宿主层：面板的 HTTP 接口、git 编排、插件接线 |
| `src/git.js` | git 原语封装（`worktree list`、`log`、`rev-list`、`diff`、`merge-tree`…） |
| `src/graph.js` | 泳道图：内容行、泳道分配、合流 |
| `src/merge.js` | 纯函数版的合并策略判断（唯一事实来源） |
| `src/tools.js` | 五个模型工具和它们的护栏 |
| `src/design-store.js` | 私有文档：内层库、三方合并 |
| `src/names.js` | 显示名与注册名两层规矩 |
| `src/project.js` | 工程形态识别（Minecraft / 通用）与布局 |
| `src/adapter-mc.js` | Minecraft 特有的那些（实例、产物、起客户端） |
| `src/win-disk.js` | Windows：解锁被占用的文件、删目录 |
| `client.js` | 浏览器侧模块：右侧栏那个页签 |
| `test/` | `node --test` 测试 |

## 许可

MIT，见 [LICENSE](LICENSE)。

本项目有一部分派生自
[dsh-mc-instances](https://github.com/xin070710/dsh-mc-instances)（MIT，
© dsh-mc-instances contributors）：工具定义的降级实现和面板的 HTTP 回环门禁。详见
[NOTICE](NOTICE)。
