CV Mobile Cloud Beta v0.8.2 — Smart Receipt Scanner
Upload/extract ALL files and the entire ocr/ directory to your existing
GitHub Pages repository root. Do not delete or recreate Supabase or change
connection credentials. No new SQL. Existing storage keys, receipt relay,
invoice sharing, customer management, supplies and dashboard are preserved.
Wait until Pages deploys, close/reopen the installed app or refresh the
browser until the header says v0.8.2. Do not clear app storage if a queued
order or purchase has not synced.

Purchases > Take Photo / Choose Photo > Scan receipt / OCR.
Preview zoom/pan, optional region-only OCR, read the bundled English engine,
correct raw text, Re-parse, select verified candidates, choose Inventory /
Supply / Expense / Equipment, verify SKU and fees, Apply to draft. Check
total, vendor and receipt before Submit for PC Approval. Unmatched stock must
be matched/created on PC. Existing attachment is retained as the full
compressed JPEG; zoom/crop affects only OCR and preview. No live optical
camera zoom. First recognition may need internet for same-origin worker
assets; photos are not transmitted to an OCR provider. Supabase still
receives the receipt via the existing private relay only when you submit.

OCR dependency notices: Tesseract.js 5.1.1, Tesseract.js-core 5.1.1 and
@tesseract.js-data/eng 1.0.0 (4.0.0_best_int model). See ocr/ licenses.
English recognition and strict candidate parser can miss or misread lines:
verify against the receipt. No receipt line is received automatically.

v0.8.1: improved local image enhancement and separate block/sparse OCR passes
with text recognition confidence. Compare readings, then verify. Multiline
barcode and price pattern, online summary totals, shipping credits and
estimated tax recognized; unreadable retail rows are hints, never automatic
imports. Use Add a verified item / correct an incomplete item when an online
receipt lacks quantity or a retail amount is unclear. Actual quantity, unit
price and extension must agree. No stock changes before PC approval.

v0.8.2: labeled online Items sections with wrapped descriptions, explicit
item #/SKU, quantity and price can be parsed. Generic price with quantity
greater than one requires corroborating line total. Printed shipping fee
labels are recognized; discrepancies show the amount, never an inferred
fee. Confirm against the original before applying to draft or submitting.
