# วางใจ (Wangjai) — ระบบจอง หลังบ้าน และบอท LINE

บริการผู้ช่วยไปรับผู้สูงอายุที่บ้าน พาไปทุกธุระ (โรงพยาบาล ธนาคาร ราชการ ซื้อของ วัด งานครอบครัว สนามบิน ฯลฯ) อยู่ด้วยตลอด ส่งกลับถึงบ้าน ในกรุงเทพฯ
ชื่อแบรนด์ LINE ID เว็บไซต์ และรหัสนัด (`WJ-0001`) อยู่ที่เดียว: `brand.config.json` (โฟลเดอร์ยังชื่อ `pai-duay-gan/` ตามเดิม)

## โครงสร้าง

| ที่อยู่ | ใช้ทำอะไร |
| --- | --- |
| `brand.config.json` | ชื่อแบรนด์ (ไทย/อังกฤษ) LINE ID ลิงก์ LINE เว็บไซต์ เบอร์เจ้าของ prefix รหัสนัด ภูมิภาค AWS |
| `web/src/` | หน้าเว็บ: `index.html`, `book.html` ฟอร์มจอง, `pay.html` หน้า QR ชำระเงิน, `admin/` หลังบ้าน, `terms/privacy`, `shared/` สูตรราคา/ยกเลิก/โปร/2 ท่าน/ค่าเย็น, QR พร้อมเพย์, กฎฟอร์ม (ใช้ร่วมกับ backend และ test) |
| `web/build.mjs` | สร้าง `web/dist/` จาก `web/src/` แทน `{{BRAND_TH}}` `{{BRAND_EN}}` `{{LINE_ID}}` `{{LINE_URL}}` `{{WEBSITE}}` `{{BOOKING_PREFIX}}` |
| `backend/src/routes/` | API สาธารณะ (`/api/config`, `/api/availability`, `/api/bookings`, `/api/pay/:id`) และหลังบ้าน (`/api/admin/*`) |
| `backend/src/repo/` | ชั้นข้อมูล: `dynamo.js` (DynamoDB ตารางเดียว) และ `memory.js` (ทดสอบ/รันในเครื่อง) ใช้สัญญาเดียวกัน (`contract.js`) |
| `backend/src/agent/` | บอท LINE: ตรวจลายเซ็น webhook, กฎบังคับในโค้ด (`policy.js`), เครื่องมือ (`tools.js`), Bedrock Converse loop (`agent.js`) |
| `backend/src/payments/` | ผู้ให้บริการรับเงิน: `opn.js` (Opn/Omise PromptPay อัตโนมัติ) และ `static-promptpay.js` (QR พร้อมเพย์ธรรมดา) + webhook |
| `backend/src/lib/approvals.js` | การอนุมัติโดยเจ้าของ: เงื่อนไขที่ต้องรออนุมัติ (ลูกค้าใหม่ คำสุขภาพ นอกเมนู/พื้นที่ เย็น/ดึก แวะเกิน 3 จุด 2 ท่าน เว็บ) การ์ด LINE ปุ่มอนุมัติ การตัดสิน ข้อร้องเรียน และการเตือน/หมดเวลา |
| `backend/src/scheduler/jobs.js` | เตือน 19:00, ยกเลิกเมื่อไม่ชำระ, ยอดส่วนเพิ่มหลังนัด, สรุป 07:00 ให้เจ้าของ, ชวนจองนัดครั้งหน้า, เตือนรายการรออนุมัติ / ปฏิเสธอัตโนมัติเมื่อเหลือไม่ถึง 24 ชม. |
| `backend/src/handlers/` | Lambda handlers (api, admin, line-webhook, line-agent, payment-webhook, scheduler) |
| `backend/dev-server.mjs` | รันทั้งระบบในเครื่องด้วย Node http + ฐานข้อมูลในหน่วยความจำ |
| `infra/` | AWS CDK v2 (TypeScript): stack `Wangjai` (ap-southeast-7) และ `WangjaiEdge` (us-east-1: WAF ใบรับรอง งบประมาณ) |
| `infra/bootstrap-github-oidc/` | CloudFormation ครั้งเดียวสำหรับให้ GitHub Actions deploy ด้วย OIDC |
| `tests/unit/` | สูตรราคา ยกเลิก QR ฟอร์ม |
| `tests/backend/` | repository (memory + DynamoDB จำลอง), บอท LINE, การชำระเงิน, งานตามเวลา, webhook, adapter |
| `tests/e2e.mjs` | Playwright ทดสอบหน้าเว็บ + หลังบ้านทั้งระบบผ่าน dev server |
| `docs/DEPLOY-AWS.md` | ขั้นตอนเปิดใช้บน AWS / LINE / Opn, เปลี่ยนชื่อแบรนด์, ค่าใช้จ่าย, rollback |
| `assets/` | รูป Instagram เมนู LINE ใบปลิว การ์ดผู้ช่วย (`node build.js` อ่านแบรนด์จาก `brand.config.json`) |
| `templates/`, `tools/` | ชีตติดตามนัด, ไฟล์ Excel บริหาร, `hash-password.mjs` |
| `aws/architecture.html` | แผนสถาปัตยกรรมที่อนุมัติแล้ว |
| `web/preview-body.html` | เนื้อหาหน้าแรกสำหรับแสดงตัวอย่างบน claude.ai (ไม่ deploy, placeholder แบรนด์ต้องแทนเอง) |

## บอทอัตโนมัติ + เจ้าของอนุมัติ
ลูกค้าเดิมที่ไม่มีเงื่อนไขพิเศษ: บอทยืนยัน ส่ง QR และจัดผู้ช่วยเองทั้งหมด
ต้องรอเจ้าของอนุมัติ (การ์ด LINE ปุ่มอนุมัติ/ไม่อนุมัติ หรือหลังบ้าน → รออนุมัติ): ลูกค้าใหม่, ข้อมูลสุขภาพที่ต้องดูแลพิเศษ, ธุระนอกเมนู/นอกพื้นที่, ช่วงเย็น/กลับหลัง 20:00, แวะเกิน 3 จุด, ไป 2 ท่าน, ทุกการจองผ่านเว็บ, **การคืนเงินทุกครั้ง**, ข้อร้องเรียน (บอทหยุดตอบลูกค้ารายนั้นชั่วคราว) รายละเอียดใน `docs/DEPLOY-AWS.md`

## รันในเครื่อง

```bash
cd pai-duay-gan
npm install
npm run dev                 # http://localhost:8788  หลังบ้านรหัส change-me-local (หรือ ADMIN_PASSWORD=...)
npm test                    # unit + backend tests
npm run test:e2e            # Playwright (ใช้ Chromium ที่ติดตั้งไว้)
cd infra && npm install && npm test && npx cdk synth   # ต้อง npm run build:web ก่อน synth
```
dev server ไม่ส่ง LINE จริง (พิมพ์ข้อความลง console) และไม่มี Bedrock (บอทตอบว่าขัดข้อง)

## Deploy
GitHub Actions → **Deploy Wangjai (AWS)** → Run workflow (`.github/workflows/deploy-aws.yml`) ดูการตั้งค่าครั้งแรกใน `docs/DEPLOY-AWS.md`

## ต้องแก้ก่อนเปิดใช้จริง
- `brand.config.json`: LINE ID `@wangjai` และเว็บไซต์ `wangjai.example` เป็นค่าตัวอย่าง
- ราคาเป็นราคาตั้งต้น รอผลสำรวจคู่แข่งและนัดทดลอง
- ต้องได้คำตอบจาก สบส. (1426) และสำนักงานเขตเรื่องใบอนุญาตก่อนเปิดรับเงิน
- เงื่อนไขบริการ/นโยบายความเป็นส่วนตัวยังเป็นร่าง ต้องเพิ่มเรื่องบอทอัตโนมัติ การประมวลผลด้วย AI (Bedrock อาจข้ามภูมิภาค) และการเก็บประวัติแชต 30 วัน
