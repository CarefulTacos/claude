# วิธีเปิดใช้ระบบบน AWS (วางใจ)

ระบบทั้งหมดอยู่บน AWS ภูมิภาคกรุงเทพฯ (`ap-southeast-7`) ยกเว้น WAF ใบรับรองโดเมน และงบประมาณ ซึ่ง AWS บังคับให้อยู่ที่ `us-east-1`

| ส่วน | บริการ AWS |
| --- | --- |
| หน้าเว็บ `/` `/book.html` `/pay.html` `/admin/` | S3 (ปิดสาธารณะ) + CloudFront (OAC) + WAF |
| API `/api/*` หลังบ้าน `/api/admin/*` webhook `/webhooks/*` | API Gateway (HTTP API) + Lambda (Node.js 22) |
| ฐานข้อมูล | DynamoDB (ตารางเดียว จ่ายตามใช้ สำรองย้อนหลัง 35 วัน) |
| รหัสผ่าน/คีย์ | Secrets Manager |
| บอท LINE | Lambda + Amazon Bedrock (Converse + Guardrail) |
| งานตามเวลา | EventBridge Scheduler (เวลาไทย) |
| แจ้งเตือน | CloudWatch Alarm → อีเมล, AWS Budgets $20/$50 |

ทุกครั้งที่ deploy ทำผ่าน GitHub Actions (ปุ่ม Run workflow) ไม่ต้องติดตั้งอะไรในเครื่อง

---

## ทำครั้งเดียวตอนเริ่มต้น

### 1. เปิดใช้ภูมิภาคกรุงเทพฯ
AWS Console → มุมขวาบนชื่อบัญชี → **Account** → **AWS Regions** → หา **Asia Pacific (Thailand) ap-southeast-7** → **Enable** (รอสักครู่จนสถานะเป็น Enabled)

### 2. เปิดสิทธิ์ใช้โมเดล AI (Bedrock)
1. เปลี่ยนภูมิภาคมุมขวาบนเป็น **Asia Pacific (Thailand)** → ค้นหา **Amazon Bedrock**
2. เมนู **Model access** (หรือ Model catalog) → ขอสิทธิ์โมเดลที่จะใช้ (กรอกแบบฟอร์ม use case ถ้าถูกถาม)
3. เมนู **Cross-region inference** → คัดลอก **Inference profile ID** ของโมเดลนั้น (มักขึ้นต้นด้วย `apac.` หรือ `global.`)
   - ถ้าโมเดลไม่มีในกรุงเทพฯ โดยตรง ให้ใช้ inference profile แบบ cross-region: ข้อมูลแชตอาจถูกประมวลผลในภูมิภาคอื่นใน APAC ให้ระบุไว้ในนโยบายความเป็นส่วนตัว
   - ถ้าในหน้า Bedrock ของกรุงเทพฯ ไม่มีโมเดลหรือ Guardrails ให้เลือกเลย แจ้งนักพัฒนา (ต้องย้าย Bedrock ไปภูมิภาคอื่น ดู "ข้อจำกัด" ด้านล่าง)
4. นำค่า ID ไปใส่ใน GitHub variable `BEDROCK_MODEL_ID` (ขั้นที่ 5) ถ้ายังไม่ใส่ บอทจะตอบว่า "ระบบขัดข้อง" และแจ้งเจ้าของทุกข้อความ

### 3. CDK bootstrap (เตรียมบัญชีให้ deploy ได้) ทั้ง 2 ภูมิภาค
เปิด **CloudShell** (ไอคอน `>_` แถบบนของ AWS Console) แล้วพิมพ์:
```bash
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
npx --yes aws-cdk@2 bootstrap aws://$ACCOUNT/ap-southeast-7 aws://$ACCOUNT/us-east-1
```

### 4. ให้ GitHub deploy ได้โดยไม่ต้องใช้ access key (OIDC)
ใน CloudShell เดิม อัปโหลดไฟล์ `pai-duay-gan/infra/bootstrap-github-oidc/github-oidc.yaml` (เมนู Actions → Upload file) แล้วพิมพ์ (แก้ `OWNER/REPO` เป็นชื่อ repo GitHub จริง):
```bash
aws cloudformation deploy --stack-name wangjai-github-oidc \
  --template-file github-oidc.yaml --capabilities CAPABILITY_NAMED_IAM \
  --parameter-overrides GitHubRepo=OWNER/REPO
aws cloudformation describe-stacks --stack-name wangjai-github-oidc --query "Stacks[0].Outputs" --output table
```
คัดลอกค่า **DeployRoleArn** (ถ้าบัญชีนี้เคยสร้าง GitHub OIDC provider แล้ว เพิ่ม `CreateOidcProvider=false` ต่อท้าย `--parameter-overrides`)
role นี้ทำได้อย่างเดียวคือ assume role ของ CDK bootstrap และใช้ได้เฉพาะ workflow ที่รันจาก branch `main`

### 5. ตั้งค่า GitHub
GitHub repo → **Settings → Secrets and variables → Actions → Variables → New repository variable**

| ชื่อ | ค่า | บังคับ |
| --- | --- | --- |
| `AWS_DEPLOY_ROLE_ARN` | DeployRoleArn จากขั้นที่ 4 | ใช่ |
| `ALERT_EMAIL` | อีเมลรับแจ้งเตือนระบบล่มและงบประมาณ | แนะนำ |
| `BEDROCK_MODEL_ID` | Inference profile ID จากขั้นที่ 2 | ใช่ (สำหรับบอท) |
| `DOMAIN_NAME` | โดเมนของเรา เช่น `wangjai.co.th` (เว้นว่าง = ใช้ `xxxx.cloudfront.net`) | ไม่ |

### 6. Deploy ครั้งแรก
GitHub → **Actions → Deploy Wangjai (AWS) → Run workflow** (ใช้เวลา ~10-20 นาที)
workflow จะ: ทดสอบ → สร้างหน้าเว็บจาก `brand.config.json` → ทดสอบโครงสร้าง AWS → deploy 2 stack (`WangjaiEdge` ที่ us-east-1, `Wangjai` ที่กรุงเทพฯ)

หลังเสร็จ เปิด AWS Console (ภูมิภาคกรุงเทพฯ) → **CloudFormation → Wangjai → Outputs** จะเห็น `SiteUrl`, `LineWebhookUrl`, `PaymentWebhookUrl`
- ถ้าใส่ `ALERT_EMAIL` จะมีอีเมลจาก AWS ให้กด **Confirm subscription**
- ถ้าใส่ `DOMAIN_NAME`: deploy ครั้งแรกจะรอการยืนยันโดเมน ไปที่ **Certificate Manager (us-east-1)** คัดลอก CNAME ไปใส่ที่ผู้ให้บริการ DNS แล้วเพิ่ม CNAME ของโดเมน (และ `www`) ชี้ไปที่ `DistributionDomain`

### 7. ใส่รหัสผ่านและคีย์ (Secrets Manager, ภูมิภาคกรุงเทพฯ)
AWS Console → **Secrets Manager** → เลือก secret → **Retrieve secret value → Edit** (แก้แบบ Key/value)

| Secret | Key | ค่า |
| --- | --- | --- |
| `wangjai/admin` | `ADMIN_PASSWORD_HASH` | รันในเครื่องที่มี Node หรือใน CloudShell: `cd pai-duay-gan && npm run hash-password -- 'ประโยครหัสผ่านยาว ๆ'` แล้ววางผลลัพธ์ (ขึ้นต้น `pbkdf2-sha256$`) เก็บแค่ hash ไม่เก็บรหัสจริง |
| | `SESSION_SECRET` | สร้างให้อัตโนมัติแล้ว ไม่ต้องแก้ |
| `wangjai/line` | `CHANNEL_SECRET` | LINE Developers → channel → **Basic settings → Channel secret** |
| | `CHANNEL_ACCESS_TOKEN` | **Messaging API → Channel access token (long-lived) → Issue** |
| `wangjai/opn` | `SECRET_KEY` | Opn Dashboard → Keys → Secret key (`skey_...`) ใช้เมื่อเลือกรับเงินผ่าน Opn เท่านั้น |
| | `PUBLIC_KEY` | `pkey_...` (ยังไม่ได้ใช้ เก็บไว้) |
| `wangjai/origin-verify` | `value` | สร้างอัตโนมัติ ไม่ต้องแก้ |

ระบบอ่านค่าใหม่ภายใน 5 นาที ไม่ต้อง deploy ใหม่

### 8. ตั้งค่า LINE Official Account
LINE Developers → channel (Messaging API):
1. **Webhook URL** = `LineWebhookUrl` จากขั้นที่ 6 (เช่น `https://xxxx.cloudfront.net/webhooks/line`) → **Verify** (ต้องขึ้น Success) → เปิด **Use webhook**
2. LINE Official Account Manager → **ตั้งค่าการตอบกลับ**: ปิด **ข้อความตอบกลับอัตโนมัติ** และ **ข้อความทักทาย** (บอทของเราตอบเอง) ให้โหมดเป็น **Webhook/Bot**
3. หา LINE userId ของเจ้าของ: LINE Developers → **Basic settings → Your user ID** (ขึ้นต้นด้วย `U`) เอาไปใส่ในหลังบ้านขั้นถัดไป

### 9. ตั้งค่า Opn Payments (ถ้าใช้รับเงินอัตโนมัติ)
1. สมัครและเปิดใช้ PromptPay ใน Opn Dashboard (ต้องผ่าน KYC ของ Opn)
2. **Webhooks** → เพิ่ม endpoint = `PaymentWebhookUrl` (เช่น `https://xxxx.cloudfront.net/webhooks/payment`)
3. ใส่ Secret key ใน `wangjai/opn` (ขั้นที่ 7)
4. ทดลองด้วย test key (`skey_test_...`) ก่อน แล้วค่อยเปลี่ยนเป็น live key

### 10. ตั้งค่าในหลังบ้าน
เปิด `SiteUrl/admin/` → **ตั้งค่า**
- พร้อมเพย์, เบอร์เจ้าของ, ราคาแพ็กเกจ
- **ระบบอัตโนมัติ**: เปิดบอท LINE, เลือกช่องทางรับเงิน (พร้อมเพย์ธรรมดา หรือ Opn), วงเงินคืนเงินอัตโนมัติ (ค่าเริ่มต้น 1,500 บาท), LINE userId ของเจ้าของ
- เมนู **ผู้ช่วย**: เพิ่มผู้ช่วย ใส่วันที่รับงาน ช่วงเวลา และเขตที่อยู่ (ใช้จัดผู้ช่วยอัตโนมัติ)

---

## บอททำอะไรเองบ้าง (เจ้าของได้รับแจ้ง ไม่ต้องอนุมัติ)

- ตอบคำถาม ตรวจคิว คิดราคา ขอความยินยอม จอง ยืนยันคิว ส่ง QR ชำระเงิน เลื่อนนัด (ถ้าเหลือเกิน 24 ชม.) ยกเลิกตามนโยบาย ตลอด 24 ชม.
- จัดผู้ช่วยที่ว่างและมีงานน้อยที่สุดในสัปดาห์ให้อัตโนมัติ ถ้าไม่มีใครว่าง ส่ง LINE แจ้งเจ้าของ
- รับเงินผ่าน Opn → สถานะเป็น "ชำระแล้ว" เอง / พร้อมเพย์ธรรมดา → เจ้าของกด "ชำระแล้ว" ในหลังบ้านเมื่อเห็นสลิป (ลูกค้าส่งรูปสลิปใน LINE ระบบจะแจ้งเจ้าของ)
- ไม่ชำระภายในกำหนด (ค่าเริ่มต้น 24 ชม.) → ยกเลิกคิวอัตโนมัติและแจ้งลูกค้า
- คืนเงิน: คำนวณตามนโยบาย ถ้าไม่เกินวงเงินและจ่ายผ่าน Opn คืนเงินให้อัตโนมัติ ถ้าเกินหรือจ่ายพร้อมเพย์ธรรมดา ขึ้นในแดชบอร์ด "รอคืนเงิน" + ส่ง LINE แจ้งเจ้าของ โอนแล้วกด "โอนคืนแล้ว"
- กฎที่บังคับในโค้ด (AI เปลี่ยนไม่ได้): ข้อความฉุกเฉิน → ตอบให้โทร 1669 และแจ้งเจ้าของทันที, ไม่ให้คำแนะนำทางการแพทย์, ส่วนลดมีแค่โปรเปิดตัวที่ตั้งไว้, เห็น/แก้ได้เฉพาะนัดของ LINE คนนั้น, ถามข้อมูลสุขภาพหลังยินยอมเท่านั้น
- 19:00 เตือนคืนก่อนนัด · 07:00 สรุปงานส่งเจ้าของ · หลังกด "เสร็จสิ้น" ส่งยอดค่ารถ/เกินเวลา + QR + ขอรีวิว · 14 วันก่อนนัดครั้งหน้า ชวนจองต่อ
- อยากหยุดบอทชั่วคราว: หลังบ้าน → ตั้งค่า → ปิด "บอท LINE ตอบและจองให้อัตโนมัติ" (บอทจะตอบว่าเจ้าของจะติดต่อกลับ และส่งข้อความต่อให้เจ้าของ)

---

## เปลี่ยนชื่อแบรนด์ / LINE ID
1. แก้ `pai-duay-gan/brand.config.json` (`brandTh`, `brandEn`, `lineId`, `lineUrl`, `website`, `ownerPhone`, `bookingPrefix`) แล้ว commit ขึ้น `main`
2. Actions → Run workflow (หน้าเว็บ ข้อความบอท และ LINE ID ในหลังบ้านเปลี่ยนตาม)
3. รูปโฆษณา/ใบปลิว: `cd pai-duay-gan/assets && npm install && node build.js`
- อย่าเปลี่ยน `brandEn` หลังเปิดใช้จริง: ชื่อ stack และชื่อตารางมาจากค่านี้ ถ้าเปลี่ยน CDK จะสร้างระบบชุดใหม่ (ข้อมูลเดิมยังอยู่ในตารางเก่าเพราะตั้ง Retain ไว้ แต่ต้องย้ายเอง)
- `bookingPrefix` เปลี่ยนเฉพาะรหัสนัดใหม่ รหัสเก่าคงเดิม

## ค่าใช้จ่ายโดยประมาณ (ช่วงเริ่มต้น นัดไม่กี่สิบครั้งต่อเดือน)
- Lambda, API Gateway, DynamoDB, S3, CloudFront, Scheduler: ส่วนใหญ่อยู่ใน free tier หรือไม่ถึง $1/เดือน
- WAF: ~$5/เดือน (WebACL) + $1 ต่อ rule ต่อเดือน (มี 5 rules) + $0.60 ต่อล้าน request → ประมาณ $10/เดือน เป็นค่าใช้จ่ายหลัก
- Secrets Manager: $0.40 ต่อ secret ต่อเดือน × 4 = $1.60
- Bedrock: คิดตามจำนวน token ของโมเดลที่เลือก (แชตจองหนึ่งครั้งใช้หลายรอบ) ดูราคาในหน้า Bedrock pricing ของโมเดลนั้น
- CloudWatch Logs เก็บ 30 วัน
- Budgets แจ้งเตือนทางอีเมลเมื่อค่าใช้จ่ายจริงเกิน $20 และ $50 และเมื่อคาดว่าจะเกิน $50 ในเดือนนั้น

## ย้อนกลับ (rollback)
- **โค้ด/หน้าเว็บ**: GitHub → revert commit ที่มีปัญหาบน `main` → Run workflow อีกครั้ง
- **บอทตอบผิด**: ปิดบอทในหลังบ้าน (มีผลทันที) แล้วแก้
- **ข้อมูล**: DynamoDB → ตาราง `wangjai-data` → **Backups → Restore to point in time** (ย้อนได้ 35 วัน) ได้ตารางใหม่ แจ้งนักพัฒนาให้สลับชื่อตาราง
- **หน้าเว็บเก่า**: S3 bucket เปิด versioning เก็บเวอร์ชันเก่า 30 วัน
- ตารางข้อมูล, bucket หน้าเว็บ และ bucket log ตั้ง **Retain**: ลบ stack แล้วข้อมูลไม่หาย

## งานประจำ
- เปลี่ยนรหัสผ่านหลังบ้าน: `npm run hash-password` → แก้ `ADMIN_PASSWORD_HASH` ใน `wangjai/admin` / ให้ทุกเครื่องหลุดจากระบบ: เปลี่ยน `SESSION_SECRET` เป็นตัวอักษรสุ่มอย่างน้อย 32 ตัว
- ล็อกอินอยู่ได้ 12 ชั่วโมง ใส่รหัสผิด 5 ครั้งใน 15 นาที พักการล็อกอิน 15 นาที
- เปลี่ยน LINE token / Opn key: แก้ใน Secrets Manager (มีผลภายใน 5 นาที)
- สำรองข้อมูลแบบอ่านง่าย: หลังบ้าน → รายงาน → ดาวน์โหลด CSV
- PDPA: หลังบ้าน → PDPA (ลบข้อมูลสุขภาพ/เบอร์/ที่อยู่ของนัดเก่า) ประวัติแชต LINE ลบตัวเองหลัง 30 วัน

## ข้อจำกัดที่ควรรู้
- ยังไม่ได้ทดสอบ deploy จริง (ไม่มีบัญชี AWS ในระหว่างพัฒนา) ทดสอบแล้วเฉพาะในเครื่องและ `cdk synth`
- สมมติว่า Bedrock (Converse + Guardrails) ใช้ได้ในกรุงเทพฯ ผ่าน cross-region inference profile ถ้าไม่ได้ ต้องย้ายส่วน Bedrock ไปภูมิภาคอื่น (เช่น Singapore) โดยตั้ง `BEDROCK_REGION` และสร้าง guardrail ในภูมิภาคนั้น
- Guardrail (หัวข้อต้องห้าม/ตัวกรอง) อาจรองรับภาษาไทยได้ไม่เต็มที่ จึงมีกฎในโค้ดกันเรื่องฉุกเฉินและคำแนะนำทางการแพทย์ไว้อีกชั้น
- Opn webhook: ระบบไม่เชื่อข้อความ webhook โดยตรง แต่ดึงสถานะ charge จาก Opn API ด้วย secret key ทุกครั้งก่อนบันทึกว่าชำระแล้ว
