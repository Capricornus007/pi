# 上游同步流程

> pi 的 fork 對上游 [earendil-works/pi](https://github.com/earendil-works/pi) 是「逐 spec 移植」而不是整樹 merge：
> fork 的偏離（自研功能、i18n、打包）必須保留，上游的新功能/修復一個個吃進來。
> 本文件是可重複的移植流程；**每批同步的內容、依據與驗證記在各套件的 `CHANGELOG.md` 的
> `## [Unreleased]`，不另外寫紀錄檔。**

## 前置事實

- remote：`origin` = `Capricornus007/pi`（自己的 fork，唯一可推送處）；`upstream` = `earendil-works/pi`。
  **嚴禁推到上游。**
- `git fetch upstream` 只更新 `upstream/*` refs，**不 fetch tags**（`--tags` 只有在要用
  `git show <tag>:<path>` 比對時才加，且推送只能 `git push origin <自己的 tag>`）。
- `packages/ai/src/models.generated.ts` 永不手改。要改就從 `packages/ai/catalog/` 重新產
  （`npm --prefix packages/ai run generate-models`），結果可以隨批次一起提交。
- `packages/ai/src/providers/data/` 是 gitignored，不進版本庫。**catalog 的
  `compat` / `finalize` 在 generate-models 時烘進那份 JSON**，所以動了
  `packages/ai/catalog/` 就必須重跑 `npm --prefix packages/ai run generate-models`，
  否則本機測試還在用舊 JSON（新測試會紅在 `getModel(...).compat` 未更新）。
  上游同機器的 `dist/` 也可能是舊的：`@earendil-works/pi-*` 套件符號連結指向
  `packages/*/dist/`，TUI 類的改動要 `npm run build:offline` 才會被別人的測試看到。
- 直依賴一律釘精確版（`npm run check` 的 `check:pinned-deps` 會擋）。
- 變更 lockfile 前方可提交（pre-commit 會擋，除非 `PI_ALLOW_LOCKFILE_CHANGE=1`）。

## 盤點分歧

```bash
git fetch upstream
# 落後多少、領先多少
git rev-list --left-right --count HEAD...upstream/main
git merge-base HEAD upstream/main

# 分類：功能 / 依賴 / 構建 / 測試 / 重構
git log --oneline HEAD..upstream/main
git log --oneline HEAD..upstream/main -- '*package.json' 'package-lock.json'   # 依賴
git log --oneline HEAD..upstream/main -- .github/workflows nix flake.nix       # 構建
git log --oneline HEAD..upstream/main -- '**/test/**'                           # 測試
git log --oneline HEAD..upstream/main -- packages/ai packages/tui packages/coding-agent
```

**分類要看的是「一個 commit 的實際改動」，不是前綴。** 上游同一版常有 `fix(ai): x` /
`fix(ai): y` 兩筆，其實碰同一個檔案，兩筆都得一起搬才會一致。

### 判斷能不能乾淨搬一個 commit

```bash
# fork 對上游 parent 在該檔上是否同版本？空輸出 = 同版本，可整檔取上游版
git diff --stat HEAD <sha>^ -- <path>
```

- 乾淨（無差异）→ `git checkout <sha> -- <paths>` 之後驗證。
- 有差異 → 逐 hunk 讀 `git diff HEAD upstream/main -- <path>`：
  對方更好/新增 → 採納；我方更好/自研 → 保留；兩邊都改同一處 → 手動合併，並說明理由。

## 隔離副本驗證（規則：先在 /tmp 驗，綠了才回寫原倉）

```bash
rm -rf /tmp/pi-sync && cp -a <repo> /tmp/pi-sync && cd /tmp/pi-sync
npm install --ignore-scripts
npm run check          # biome + pinned-deps + runtime-deps + ts-imports + entry-graphs + install-lock + tsc
./test.sh              # packages/* 全量非 e2e
# 只跑相關套件更快（check 通過後）：
node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/<file>.test.ts
```

`npm run check` 會 `--write` 修 biome 格式：**先跑過一次，讓格式化落地再排版差異比較**。
`./test.sh` 用獨立 temp root 與精簡環境，不是 mock。

## 回寫與提交

```bash
# 只 add 自己改的檔（多 session 並行，禁 git add -A / git add .）
git add <path1> <path2>
git commit -m "sync(upstream): <範圍> (earendil-works/pi <sha>)"
```

一個批次一個 commit，訊息寫清楚範圍與上游 sha。破壞性移植要在訊息裡標 `BREAKING:` 並
讓 `CHANGELOG.md` 的 `### Breaking Changes` 記一條。

## 批次順序原則

1. **依賴 / 構建 / lockfile**：風險最低，直接讓引擎吃到新版本。
2. **純 bug 修復**（不改公開 API、不加新功能）：次低。
3. **新功能 / API 增益**（新增 API、新增 provider 能力）：需一併搬測試。
4. **破壞性變更 / 大重構**：最後，且要單獨一批 + 標 BREAKING。
5. 上線前確認該批對 `packages/coding-agent`、`packages/tui`、`packages/ai` 的影響都驗到。

## 不適合整檔照搬的辨識訊號

- 檔案裡有 fork 自研的 `t` / i18n 呼叫（上游無 i18n）→ 逐 hunk 搬功能，保留翻譯。
- 上游刪掉了我方正在消費的函式/參數 → 先找 fork 的消費點，跟著改；沒有就留著不動。
- 上游該檔同時被「新功能」和「純搬運」兩種意圖改過 → 拆成多批，先搬純搬運部分。