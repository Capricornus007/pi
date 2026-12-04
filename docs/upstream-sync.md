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
# 取路徑清單要連新檔一起：git status --porcelain 前兩欄只列已追蹤檔的變更，
# 新增檔在 '??' 區段，只擷前兩欄會漏掉整批新檔（ERNDL-1354 就因此少交 10 個檔）。
changed=$(git status --porcelain | grep -v '^??' | awk '{print $NF}')
untracked=$(git status --porcelain | grep '^??'  | awk '{print $NF}')
git add $changed $untracked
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

## chord 與 apps/p4 的跟進決策（已翻案）

**決策沿革**：引擎面（`packages/ai` / `tui` / `coding-agent` / `mcp` / `env`）一度以「不影響引擎面」
為由暫不跟 chord 與 p4；該決策**已翻案，現在兩塊都要跟**——chord 是 Chord v2 的地基，
且 `packages/durable` 的 2 筆剩下的工作被 chord 擋住，不跟 chord 就吃不到。

順序：**先 `packages/chord`（約 119 筆），吃完再 `apps/p4`（約 412 筆）**，分批小步走。

- **`packages/chord`**：Chord v2 的分散式/本地儲存層（ERNDL-13xx/14xx 系列）。
  上游每筆改良都假定 Chord v2 slice 議程（`packages/chord/docs/slices.md`）與
  `design.md` 的資料模型，逐 spec 搬；程式風格必須符合 `AGENTS.md` 的
  「Chord v2 Code Style」，不合的上游程式碼**改寫成合我方風格**，不原樣貼。
  暫時不動的 slice 記進 `slices.md` 的 Carry-over 區段。
- **`apps/p4`**：上游 4.0 的網頁 app（base、plugins：control/harness/things/providers/environments）。
  跟進前先讀 `apps/p4/docs/README.md` 與其列出的指南；它有自己的測試面
  （`cd apps/p4 && npm test`），不在根的 `./test.sh` 內。

先吃引擎面（`packages/ai` / `tui` / `coding-agent` / `mcp` / `env` 現已 0 筆）
是順序問題，不是範圍排除。

**原連鎖受阻（已解）**：`packages/durable` 的 `21b2e786ce`（indexed strings 改存純文字 + schema v3 遷移）
與 `1dfb0e6804`（`defineDocument` / `self.document`）曾因為我方 chord 尚無 `store/caches.ts`、
`WriteOrder` 的 `"check"` 值、以及 `defineDocument` 匯出而搬不動（隔離副本實測 TS2307/TS2322/TS2554/TS2724）。
隨著 chord 開始跟進，這些前提會被補上；跟到時重試這兩筆。

## 不適合整檔照搬的辨識訊號

- 檔案裡有 fork 自研的 `t` / i18n 呼叫（上游無 i18n）→ 逐 hunk 搬功能，保留翻譯。
- 上游刪掉了我方正在消費的函式/參數 → 先找 fork 的消費點，跟著改；沒有就留著不動。
- 上游該檔同時被「新功能」和「純搬運」兩種意圖改過 → 拆成多批，先搬純搬運部分。

## 共享工作樹的兩條實作紀律

這個 repo 有多個 session 並行，除了「只 add 自己的檔」，還有兩條用換來的教訓：

- **不要讓自己的變更以「未提交」狀態擱在工作樹**。你把檔寫進原倉、還在跑驗證時，
  別的 session 的 `git add`/`git commit` 會把它一起帶走（ERNDL-1390 就真的發生過：
  另一 session 的 `chore(deps)` commit 夾帶了 22 個 chord 檔）。正確做法是
  **批次內容先落在隔離副本，驗證過、要回寫時才動原倉，並且回寫與 commit 之間不留空窗**。
- **`npm run check` 與 `./test.sh` 不要同時跑**。兩者都是重 CPU；併發下 `./test.sh` 的
  5 秒逾時類測試會整批假紅。實測對照：同一批 chord 程式碼，check 與 test 併發跑出
  **22 failed**（逾時類全紅），分開跑只剩 **2 failed**（皆為表內既有）。若看到失敗數
  突然膨脹，先確認是不是兩個併發著跑，再逐個單獨重跑——逾時類結論以單獨重跑為準。
  另有判據：**一批裡同時有 docs 與 < 20 行程式碼，照程式批辦**（全標準），因為 docs
  與程式碼的邊界有時很細（改了 example 的範例碼號也會被 `test/examples` 跑到）。

另注：隔離副本若因磁碟滿而 `cp -a` 中斷，`node_modules` 會不完整，`check:pinned-deps`
也會誤報「resolves to 舊版」。遇到時先 `df -h /tmp`，清乾淨再重做副本；判定以**原倉**
的 `npm run check` 為準，因為原倉的 `node_modules` 是完整的。

## apps/p4 的跟進狀態與受阻項

p4 已完成 ERNDL-1346（interfaces，35 commit / 134 檔，`1568c3545b`）。其餘受阻的：

- **ERNDL-1391**（the page shares React DOM / Marked / Elanor's Base UI parts with web facets，9 commit）：
  它的 `src/api/v1/web.ts` import `plugins/chrome/contract.web.ts` 與
  `plugins/layout/contract.web.ts`，還要 `plugins/things/contract.web.ts` 的 `AddThing` / `AppEntry` 等
  新匯出。前兩個 plugin **本倉庫沒有**（我方 p4 只有 control / harness / notes / runner / sign-in / things 六個，
  上游另有 chrome / environments / layout / providers 四個）。實測：套用後 p4 tsc 116 個錯。
  → 等 chrome 與 layout 兩個 plugin 落地後再回頭。

- **ERNDL-1252**（code mode in the harness: kind tools behind it，14 commit）：它的
  `src/api/v1/testing.ts` 需要 `idle-plugins-view.ts` / `plugin-failures.ts` /
  `api/v1/browser.ts` / `api/v1/open-page.ts`，而這四個分別由 ERNDL-1312 與 ERNDL-1311 建立。
- **ERNDL-1311 + ERNDL-1312**（48 / 13 commit，合併試 61 commit）：都需要 `plugins/chrome` 與
  `plugins/layout`；單獨試 ERNDL-1311 仍有 181 個錯，根因同樣是 chrome 的 frame.tsx 等著
  breadcrumb / corner-button / hold-boundary 等自己 ticket 內的檔案（套用順序捲進去 1271 的檔）。
- **ERNDL-1271**（chrome plugin 本身，85 commit）：實測 260 個錯，且錯誤是 `"home"` 沒有重疊、
  `setHome` 不存在——它還要更後面 ticket 的 home views。

**結論：ERNDL-1252 / 1311 / 1312 / 1391 / 1271 是一條朝上的相依鏈，全部卡在 `plugins/chrome`
與 `plugins/layout` 這兩個本倉庫沒有的 plugin；而 chrome 自己又等著 home views（ERNDL-1379 之後）。**
整條鏈要嘛一次吞掉 85+ 筆，要嘛等它們的先備齊。依降級方案記此，換真正自治的批。

**順序陷阱（記住）**：ERNDL-1346 的 commit 會把 `plugins/things/jobs.ts` 覆寫回 `defineState`，
所以 ERNDL-1374 的 p4 部分（defineDocument 改名）必須**疊在 1346 之後**套。反過説，
任何會碰到 jobs.ts 的 p4 批次都要確認這一層還在。

## 套用完一批，掃一次空檔

把上游 commit 的檔逐個 `git show <sha>:<path> > <path>` 寫進工作樹時，若那個檔在該 commit **已被刪除**，
`git show` 會失敗，而 `> <path>` 已經把檔開成 0 位元組。首版不會報錯，只會在該 app 的測試裡以奇怪方式爆
（p4 的 `test/headers.test.ts` 就是這樣抓到 10 個空殼：它斷言每個原始檔開頭都有註解）。

批次套用完、跑 check 之前，先掃一次：

```bash
find <批次的根目錄> -name '*.ts' -o -name '*.tsx' | xargs -I{} sh -c '[ -s "{}" ] || echo "EMPTY {}"'
```

或更快：`find <根> -size 0 -name '*.ts*'`。另外，**跑該 app 自己的測試**往往比根目錄的 check 更早抓到這類問題。

## 降級方案（已預先授權）

某些上游 ticket 需要**尚未移植的上游狀態**才能成立。硬搬會產生兩種壞結果：為了讓 tsc 過而改壞語意，
或把好幾個 ticket 打成一長串才能編譯。兩者都禁止。

判定標準：**實測可編譯**。在隔離副本把該 ticket 的檔套上去、跑 `tsc --noEmit`（或 `npm run check`）：

- 0 錯誤 → 正常批次。
- 錯誤指回**本批自己該有的檔**（漏 import 區段、漏新檔）→ 補齊再驗。
- 錯誤指回**別的 ticket 才有的模組**（例如 `Cannot find module './cache-commit.ts'`、
  `TableSql.getManyColumns` 不存在）→ 該 ticket 不是獨立可移植的。兩條路：
  1. 先把它的前置 ticket 吃掉（ERNDL-1354 就是這樣被提前的：它是 ERNDL-1399 的前置，
     硬搬後者會炸出 2300+ 個 tsc 錯誤，根因正是缺 cached tables 這一塊）；或
  2. 記進 `packages/chord/docs/slices.md` 的 Carry-over，**寫明缺哪個前置**，然後跳過。

連續兩批都出現「搬不動」時停下來回報，由維護者決定是否為那幾個大塊調整整個順序，或接受降級。

## 已知既有問題（非同步造成，別當成環境噪音）

`packages/chord` 的全量 `./test.sh` 有幾個失敗在**未改動的基線上同樣失敗**，逐一相同。記下來免得
以後被順手歸類成「偶發」而永遠擱著：

| 測試 | 形態 | 基線重現 |
| --- | --- | --- |
| `packages/chord/test/state-fuzz.test.ts` | 斷言收斂失敗 | 是（同一份 `./test.sh` 下 2 failed \| 42 passed，與改動與否無關） |
| `packages/chord/test/codemode.test.ts` | 2 筆 | 是（隔離副本才出現） |
| `packages/chord/test/link/channel.test.ts` | stall 逾時/斷言 | 是 |
| `packages/chord/test/output-skip.test.ts` | 5 s 逾時 | 併發下有 CPU 爭搶時才出現；單獨重跑 4/4 過 |
| `packages/chord/test/host/retained.test.ts` | `object:Array +8` 記憶體成長斷言 | 全量併載下才出現；單獨重跑 5/5 過（ERNDL-1358 批次實測） |
| `packages/chord/test/remote/bindings.test.ts` | 5 s 逾時 | 全量併載下才出現；單獨重跑 3/3 過（ERNDL-1358 批次實測） |
| `packages/chord/test/host/follow.test.ts` | GC 斷言 | 是 |
| `packages/chord/test/examples/61-tutorial/tutorial.test.ts` | 需要 built `dist/` | 是（跑 `npm run build:offline` 後可解） |
| `packages/chord/test/node/workers/main.test.ts` | SIGTERM 5 s 逾時 | 是 |

**判定要領**：全量 `./test.sh` 與單獨跑的結論可能相反。凡是只在全量下失敗、單獨重跑即過的，先歸入
「併載時序」類，但**必須實測單獨跑過**再下結論，不能只憑基線也紅結案；retained 與 bindings 就是這樣
排除的。

前兩項（state-fuzz、link/channel）值得留意：它們**在單獨跑時也穩定失敗**，只是基線與改動後一樣，
所以不是同步引入；但「基線也紅」不等於「沒問題」，可能是磁碟慢／併發下才暴露的競態。追查時以
`git stash` 出乾淨樹再跑一次確認，不要只憑「上游也紅」結案。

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