CV Mobile Cloud Beta v0.8.3 — PDF + Smart Receipt Scanner
Upgrade PC to v2.7.3 and run Supabase migration 010 first.
Upload/extract ALL files, including pdf/ and ocr/, to existing GitHub Pages
root. Do not recreate Supabase, change credentials or clear app storage.
Wait for Pages deployment and refresh/reopen until header is v0.8.3.

Purchases > Take Photo / Choose Photo or PDF > Scan receipt / OCR.
Original PDF attachments: 1 MiB maximum; 1–10 pages; no password protection.
Larger PDFs can be scanned on desktop (up to 30 MiB).
Direct text extraction for digital PDFs; scanned pages use local bundled
English OCR, or force OCR on current page, zoom/pan, region selection,
combine readings, and edit raw text. Check duplicate text and totals.
Amazon-style product hints may suggest a quantity from a single-product
subtotal and unit price, but must be manually verified. Enter the correct
SKU or choose exact inventory/supply match; optionally remember an explicitly
verified vendor-specific SKU/description match on this device. Check color
and size. Select verified rows and type (Inventory/Supply/Expense/Equipment),
confirm fees and Apply to draft. Verify vendor, date, total, and original
receipt before Submit for PC Approval. No stock movements until PC approval.
Original PDF is privately transferred unchanged with a verified checksum,
using the existing 1 MiB cap. Image receipts still use compressed JPEG.
No OCR provider receives your receipt. Existing cloud cleanup is opt-in
and only after PC archive, backup, and purchase record are verified.
First recognition or PDF font resources may need internet to load local
same-origin assets. Tesseract.js 5.1.1, Tesseract.js-core 5.1.1,
@tesseract.js-data/eng 1.0.0; PDF.js 4.10.38 (see included licenses).
