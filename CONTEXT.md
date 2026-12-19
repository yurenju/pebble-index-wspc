# Pebble Index → WSPC Drive / Kushi

把 Pebble Index 01 錄音戒指產生的逐字稿，轉送進擁有者自己的 WSPC Drive 裡的一個檔案、擁有者自己架的 Kushi 筆記庫裡的一篇筆記，或兩邊都送。只給一個人用。

## Language

**擁有者（Owner）**:
部署並使用這個服務的那一個人。服務只寫進擁有者自己的目的地（WSPC Drive、Kushi 筆記庫），沒有其他使用者，也沒有登入。
_Avoid_: 使用者、帳號、member

**Webhook**:
Relay 對外的那一個網址加驗證 secret，由擁有者貼進 Pebble app；Pebble app 的兩種手勢都可以指向它，逐字稿全部送到同一組目的地。
_Avoid_: endpoint、hook、trigger

**目的地（Destination）**:
逐字稿要接上去的地方：一個 WSPC Drive 檔案（由 library 加上檔案路徑決定），或 Kushi 筆記庫裡的一篇筆記（由伺服器、筆記庫、筆記路徑加上章節標題決定）。至少設一個，可以兩個都設；兩個都設時，每段逐字稿都寫進兩邊。寫在部署設定裡。
_Avoid_: target、output

**逐字稿（Transcript）**:
Pebble app 對一次錄音轉出的一段純文字，一次 webhook 請求帶一段。
_Avoid_: transcription、note、memo

**項目（Entry）**:
一段逐字稿接進目的地之後的那一行，帶著錄音當下的日期與時間；兩個目的地用同一行格式。一段逐字稿在每個目的地最多變成一個項目；空白的逐字稿不會變成項目。
_Avoid_: 記錄、line、row

**Relay**:
這個服務本身在 Pebble 與 WSPC、Kushi 之間扮演的角色：收 Pebble 的請求、轉成目的地要的格式再寫進去。
_Avoid_: proxy、bridge
