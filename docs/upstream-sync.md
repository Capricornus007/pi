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

## 為何 chord 與 apps/p4 暫不跟

落後數集中在兩塊，但它們不是「漏跟」，是**範圍決策**：

- **`apps/p4`（約 412 筆）**：上游 4.0 的網頁 app（base、plugins：control/harness/things/providers/environments），
  在本倉庫沒有對應消費者。它是上游自己的產品線，不是 pi 引擎的依賴；搬進來只會得到大量
  無法執行的檔案與其測試。
- **`packages/chord`（約 119 筆）**：上游自研的分散式/本地儲存層（ERNDL-13xx/14xx 系列）。
  本倉庫的持久化走自己的 `packages/durable` / 會話庫 / MCP，**沒有 import chord**（`check:ts-imports`
  與 `check:runtime-deps` 都不認它）。上游對 chord 的每筆改良都假定 Chord 的資料模型與 v2 slice 議程，
  移植到另一套儲存實作等於重寫，且沒有使用者可見收益。

兩者的共同點：**不影響 `packages/ai` / `packages/tui` / `packages/coding-agent` 這三個引擎面**，
也不會因為不跟而上游 API 斷裂（我方沒有任何 chord / p4 的 import 或依賴）。
因此先吃引擎面（`packages/ai` / `tui` / `coding-agent` / `mcp` / `env` 現已 0 筆），
這兩塊留到有實際需求時再逐 spec 評估。

**已知連鎖受阻**：`packages/durable` 的 `21b2e786ce`（indexed strings 改存純文字 + schema v3 遷移）
與 `1dfb0e6804`（`defineDocument` / `self.document`）**搬不動**，它們依賴我方 chord 尚無的東西 ——
`store/caches.ts`、`WriteOrder` 的 `"check"` 值、以及 `defineDocument` 匯出。在隔離副本實測：
`packages/chord/src/store/store.ts` 報 TS2307/TS2322/TS2554，`store-storage.test.ts` 報 TS2724
（`@earendil-works/chord` 無 `defineDocument`）。要先跟 chord 的儲存層 slice 才能動 durable 這兩筆，
屬同一範圍決策，一併記住，不要以為漏了。

## 不適合整檔照搬的辨識訊號

- 檔案裡有 fork 自研的 `t` / i18n 呼叫（上游無 i18n）→ 逐 hunk 搬功能，保留翻譯。
- 上游刪掉了我方正在消費的函式/參數 → 先找 fork 的消費點，跟著改；沒有就留著不動。
- 上游該檔同時被「新功能」和「純搬運」兩種意圖改過 → 拆成多批，先搬純搬運部分。

## 上游提交順序的地雷

`git log HEAD..upstream/main` 是**新到舊**輸出，容易把父子關係讀反。取單一檔的最終內容前，先用
`git rev-list --children` 或 `git cat-file -e <sha>:<path>` 確認父子與存在性：

- 同一串改動（如新增 API → 改名）中，**後面那筆可能把前面新增的檔整個刪掉再重建**，
  只取中間態會拿到「功能缺席」或「半套」的程式（實例：`openrouter-images` 在改名提交中一度消失，
  最終態才兩個 API 並存）。
- 同理，`git checkout <sha> -- <多個檔>` 讓不同檔案落在不同 sha 的內容混在一起；
  這批只要有一個檔應取最終態，其餘也一律取最終態（`upstream/main:<path>`），再逐檔 `diff` 核對。
- 檔案改名要 `git mv` 出 rename 記錄：先 `git checkout HEAD -- <舊檔>` 還原，再 `git mv`，
  最後寫入新內容；直接覆寫舊檔只會被記成 M，失去 rename 追蹤。