# dsh-worktree-board

右侧栏的「工作树」页面：看清一个仓库的所有检出，并一键把**当前会话**的工作目录切进去。

## 它解决什么

多 Agent 并行改同一个仓库时，代码层靠 git worktree 分区，运行时层靠 `run/<实例>/` 分区。
但「我现在这条会话到底在哪个检出里、它相对基线偏了几条提交、改了多少行」以前只能靠
`git worktree list` + `git status` 手工拼。这个页面把它变成一屏：

**上半是提交图**（`git log --graph`，等宽渲染）：分支标签直接打在图上的提交行里，
点了标签就切进那个检出；哪个检出停在这一行、脏不脏，用 `◀ 名字` 和 `⚠` 标在同一条线上。

**下半是检出行**：每个检出一行，两行文字 —— 第一行名字/分支/领先落后，第二行已提交与未提交的改动量。

| 字段 | 含义 | 怎么算的 |
|---|---|---|
| 领先 / 落后 | 相对基线几条提交 | `git rev-list --left-right --count 基线...HEAD` |
| 已提交 | **这条分支自己带进来的**改动 | `git diff --shortstat 基线...HEAD` |
| 未提交 | 工作树相对 HEAD 的改动（含暂存），未跟踪单列 | `git diff HEAD --shortstat` + `git status --porcelain` |
| 运行时 | `run/` 下建了哪些 `-Pinstance` 实例 | 扫 `run/<名字>/{mods,options.txt}` |

## 三个动作

- **进入**：把会话工作目录切到该检出。走宿主 `workingDirectory.set` —— 和 Agent 的
  `working_directory` 工具同一套实现，切换会写进会话记录，模型下一轮看到的 cwd 就是它。
- **新建并进入**：走宿主的 worktree 运行时（`ctx.worktrees.create`），新检出落在
  `<仓库>/.agents/worktrees/<名字>`，分支与提交由 git 自己管理。
- **刷新**：重扫（宿主侧有 2.5 秒缓存）。

## 安装与配置

```powershell
# 装进当前 profile（本地目录）
# 由 Agent 调 plugin_manager install_bundle，装完重启 DSH Web/Desktop
```

配置在 `cordis.patch.yml`：

```yaml
- insert:
    - id: worktree-board
      name: dsh-worktree-board
      config:
        repository: 'D:\...\catoxides-battle-rebuild-241'   # 主检出路径，留空则从会话 cwd 向上找
        base: main                                          # 基线分支，留空自动选 main → master
```

## 边界

- 页面只接受本机回环请求（自定义请求头 + Host/Origin 校验），别的网页借不了道。
- 「进入」只允许切到**本仓库已登记的检出**，不接受任意路径。
- 不是启动器，也不改工程文件：只读 git 与 `run/`，写操作只有「切目录」和「建检出」。
- 会话没在运行时（比如刚新建、还没发消息）不能切目录 —— `agents.get(sessionId)` 为空，
  页面会如实报错，不会假装成功。
