# เปิดใช้ Amazon Quick กับวางใจ (ทำเมื่อพร้อม)

Amazon Quick (ชุดเครื่องมือ AI สำหรับงานธุรกิจของ AWS: Quick Sight แดชบอร์ด, chat agent, Quick Index, Quick Flows) **ยังไม่ได้สมัคร** ระบบเตรียมทุกอย่างไว้แล้ว เมื่อเปิดใช้จะทำตามขั้นด้านล่างได้เลยโดยไม่ต้องแก้โค้ด

## ที่เตรียมไว้แล้ว (มากับการ deploy ปกติ)

| ส่วน | อยู่ที่ไหน | ใช้ทำอะไร |
| --- | --- | --- |
| Export ทุกคืน 03:00 | S3 bucket `AnalyticsBucketName` (Outputs ของ stack `Wangjai`) โฟลเดอร์ `wangjai/` | ข้อมูลตัวเลขสำหรับแดชบอร์ด ไฟล์แบบ JSON Lines (1 บรรทัด = 1 แถว) |
| ตาราง Glue | ฐานข้อมูล `wangjai_analytics`: `bookings`, `approvals`, `chats`, `audit` | ให้ Athena (บริการ query ไฟล์ใน S3 ด้วย SQL) อ่านไฟล์เป็นตาราง |
| Athena workgroup | `wangjai-analytics` (จำกัด 1 GB ต่อ query) | แหล่งข้อมูลของ Quick Sight |
| ประตูข้อมูลสด | AgentCore Gateway `wangjai-owner-tools` (stack `WangjaiAgents`) | ให้ chat agent ของ Quick ถามข้อมูลล่าสุดได้ แบบอ่านอย่างเดียว |
| สิทธิ์เข้าประตู | Cognito app client `amazon-quick` (OAuth แบบ client credentials หมายถึง เครื่องกับเครื่องคุยกันด้วยรหัสลับ ไม่มีคนล็อกอิน) | Quick ขอ token ก่อนเรียกเครื่องมือ |

**ข้อมูลที่ไม่มีใน export และในประตู owner-tools**: ชื่อ เบอร์โทร ที่อยู่ ข้อมูลสุขภาพ LINE userId (มีการทดสอบอัตโนมัติกันไว้) มีแค่รหัสนัด วันที่ เขต ประเภทธุระ แพ็กเกจ ยอดเงิน สถานะ เวลารออนุมัติ ผลการตรวจของ AI

## ก่อนสมัคร ตรวจ 3 เรื่อง
1. **ภูมิภาค**: ดูว่า Amazon Quick เปิดในภูมิภาคไหน (หน้า Quick ใน AWS Console) ข้อมูลของเราอยู่กรุงเทพฯ ถ้า Quick Sight ต่อ Athena ข้ามภูมิภาคไม่ได้ ให้แจ้งนักพัฒนาย้าย export ไปภูมิภาคเดียวกับ Quick (ข้อมูลไม่มีตัวตนลูกค้า แต่ต้องเพิ่มในนโยบายความเป็นส่วนตัวว่าใช้ภูมิภาคนั้น)
2. **ราคา**: Quick คิดรายผู้ใช้ต่อเดือน ใช้ 1 บัญชี (เจ้าของ) ก็พอ ดูหน้า pricing ก่อน
3. **ผู้ดูแล**: สมัครด้วยบัญชี AWS เดียวกับระบบ เลือก IAM Identity Center หรืออีเมลของเจ้าของ

## ขั้นที่ 1: แดชบอร์ดธุรกิจ (Quick Sight)
1. Quick → **Manage account → AWS resources** → เปิด **Amazon Athena** และ **Amazon S3** → เลือก bucket `AnalyticsBucketName` (ให้สิทธิ์อ่าน + เขียนโฟลเดอร์ `athena-results/`)
2. **Datasets → New dataset → Athena** → workgroup `wangjai-analytics` → database `wangjai_analytics` → เลือกตาราง (ทำทีละตาราง) → **Import to SPICE** (เก็บสำเนาใน Quick ให้เปิดเร็ว) → ตั้ง **Refresh ทุกวัน 04:00 (Asia/Bangkok)**
3. กราฟที่แนะนำ

| หัวข้อ | ตาราง | วิธีทำ |
| --- | --- | --- |
| จำนวนนัดต่อสัปดาห์ แยกสถานะ | bookings | แกน X = `date` (Week), สี = `status` |
| รายรับ / ค่าผู้ช่วย / กำไรขั้นต้นต่อเดือน | bookings | กรอง `status` ไม่ใช่ cancelled, ผลรวม `customer_total`, `assistant_pay`, `gross_profit` |
| ช่องทางจอง (LINE/เว็บ) และเขตยอดนิยม | bookings | `channel`, `district` |
| วันในสัปดาห์ที่คนจองมาก | bookings | `weekday` (0 = อาทิตย์) |
| เวลารออนุมัติเฉลี่ย | approvals | ค่าเฉลี่ย `wait_minutes` แยก `type` |
| ผู้ตรวจ AI พักงานกี่ครั้ง | chats | นับแถวที่ `reviewer_actions` มี `hold` หรือ `reply_review` = `block` |
| ปัญหาที่ผู้ตรวจย้อนหลังพบ | audit | นับตาม `severity` และ `date` |

4. **Publish dashboard** → แชร์ให้ตัวเอง (เปิดในแอปมือถือ Quick ได้)

## ขั้นที่ 2: แชทถามธุรกิจ + คู่มือ (chat agent + Quick Index)
1. **Spaces → Create space** ชื่อ `วางใจ คู่มือ` → อัปโหลดไฟล์: `docs/DEPLOY-AWS.md` (ส่วน "บอททำอะไรเอง" และ "ทีม AI"), หน้าเงื่อนไขบริการ, นโยบายความเป็นส่วนตัว, ตารางราคา, คู่มือผู้ช่วย (ถ้ามี) — Quick Index จะทำดัชนีให้ค้นได้
2. ใน space เดียวกัน เพิ่มแดชบอร์ดจากขั้นที่ 1 (และ dataset) เป็นแหล่งข้อมูล
3. **Chat agents → Create** ชื่อ `ผู้ช่วยธุรกิจวางใจ` → เลือก space นี้ → ใส่คำสั่ง (instructions):
   > ตอบเป็นภาษาไทย สั้น ชัด ตัวเลขต้องมาจากแดชบอร์ดหรือเครื่องมือ owner_* เท่านั้น ถ้าไม่มีข้อมูลให้บอกว่าไม่มี ห้ามเดา เรื่องนโยบายให้อ้างจากเอกสารใน space ห้ามให้คำแนะนำทางการแพทย์ ข้อมูลลูกค้าเป็นรหัสเท่านั้น ถ้าต้องการชื่อหรือเบอร์ ให้บอกให้ดูในหลังบ้านวางใจ
4. ตัวอย่างคำถาม: "เดือนนี้กำไรขั้นต้นเท่าไร เทียบเดือนก่อน", "เขตไหนจองเยอะสุด 3 เดือนล่าสุด", "นโยบายคืนเงินถ้ายกเลิกก่อน 24 ชม. ว่ายังไง", "สัปดาห์นี้ AI พักงานให้ผมตรวจกี่ครั้ง เพราะอะไร"

## ขั้นที่ 3: ถามข้อมูลสด (Action ผ่าน MCP ไปที่ AgentCore Gateway)
แดชบอร์ดอัปเดตวันละครั้ง ถ้าต้องการข้อมูล ณ ตอนนี้ (เช่น "พรุ่งนี้มีนัดอะไร") ให้ต่อประตู owner-tools:
1. หาค่าใน **CloudFormation → WangjaiAgents → Outputs** (ภูมิภาคสิงคโปร์): `OwnerGatewayUrl`, `OwnerGatewayTokenUrl`, `OwnerGatewayClientId`, `OwnerGatewayScope`
2. หา client secret: **Cognito → User pools → wangjai-owner-tools → App clients → amazon-quick → Show client secret** (คัดลอกไปวางในหน้า Quick โดยตรงเท่านั้น ห้ามส่งในแชตหรืออีเมล)
3. Quick → **Integrations → Actions → Add → Model Context Protocol (MCP)**
   - Server URL = `OwnerGatewayUrl`
   - Authentication = **Service authentication (OAuth 2.0 client credentials)** → Client ID, Client secret, Token URL = ค่าด้านบน, Scope = `OwnerGatewayScope`
4. Quick จะเห็นเครื่องมือ (อ่านอย่างเดียวทั้งหมด):

| เครื่องมือ | ได้อะไร |
| --- | --- |
| `owner_list_bookings` | นัดในช่วงวันที่ (รหัส วัน เวลา สถานะ เขต ธุระ ยอด) |
| `owner_booking_detail` | รายละเอียดนัดตามรหัส (ไม่มีชื่อ/เบอร์/ที่อยู่) |
| `owner_pending_approvals` | เรื่องที่รอเจ้าของอนุมัติ |
| `owner_month_summary` | สรุปเดือน: จำนวนนัด รายรับ ค่าผู้ช่วย กำไรขั้นต้น ยกเลิก |
| `owner_assistant_schedule` | ตารางงานผู้ช่วยของวันที่ระบุ |
| `owner_audit_report` | รายงานผู้ตรวจย้อนหลังของวันที่เลือก |

5. เพิ่ม action นี้ให้ chat agent `ผู้ช่วยธุรกิจวางใจ` → ทดสอบ "พรุ่งนี้มีนัดกี่นัด มีเรื่องรออนุมัติไหม"
- ทุกการเรียกผ่าน AgentCore Policy (บันทึกไว้ใน CloudWatch) และ IAM ของ Gateway เรียกได้แค่ Lambda เครื่องมือ ประตูนี้ไม่มีเครื่องมือจอง ยกเลิก หรือรับเงิน
- เปลี่ยนรหัสลับ: Cognito → app client → **Rotate secret** แล้วแก้ใน Quick action

## ขั้นที่ 4: รายงานอัตโนมัติ (Quick Flows)
**Flows → Create flow** (เขียนสิ่งที่อยากได้เป็นภาษาไทย) แล้วตั้งเวลา ตัวอย่าง:
1. **ทุกวันจันทร์ 08:00** — "สรุปสัปดาห์ที่แล้วของวางใจจากแดชบอร์ด: จำนวนนัด รายรับ กำไรขั้นต้น เทียบสัปดาห์ก่อน เขตยอดนิยม 3 อันดับ เวลารออนุมัติเฉลี่ย และปัญหาที่ผู้ตรวจย้อนหลังพบซ้ำ เสนอสิ่งที่ควรปรับ 3 ข้อ ส่งอีเมลถึงฉัน"
2. **วันที่ 1 ของเดือน 09:00** — "สรุปเดือนที่แล้วด้วย owner_month_summary และแดชบอร์ด ทำเป็นรายงานหน้าเดียวสำหรับบัญชี: รายรับ ค่าผู้ช่วย กำไรขั้นต้น จำนวนยกเลิกและคืนเงิน"
3. **ทุกวัน 18:00** — "ใช้ owner_list_bookings ของพรุ่งนี้และ owner_assistant_schedule บอกว่านัดไหนยังไม่มีผู้ช่วยหรือยังไม่ชำระ"

## ปิดหรือยกเลิก
- ยกเลิก Quick: ไม่กระทบระบบจอง
- หยุด export: ลบ schedule `wangjai-analytics-export` ใน EventBridge Scheduler (หรือแจ้งนักพัฒนาปิดใน CDK)
- ปิดประตูข้อมูลสด: Cognito → ลบ app client `amazon-quick` (Gateway จะไม่รับ token ใด ๆ อีก)

> หมายเหตุ: ชื่อเมนูใน Amazon Quick อาจเปลี่ยนตามเวอร์ชัน ขั้นตอนนี้เขียนจากโครงสร้างบริการ ณ ปลายปี 2025 ยังไม่ได้ทดลองกับบัญชีจริง
