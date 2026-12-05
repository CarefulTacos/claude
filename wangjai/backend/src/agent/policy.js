// Hard rules enforced in code before/after the model (the model never decides these).

const EMERGENCY = [
  /หมดสติ/, /ไม่รู้สึกตัว/, /หายใจไม่ออก/, /หายใจลำบาก/, /หายใจไม่ทัน/, /เจ็บหน้าอก/, /แน่นหน้าอก/, /เจ็บแน่นหน้าอก/,
  /(?<!เคย)ล้ม(?!เลิก|ละลาย|หมอน)/, /(?<!เบอร์|ติดต่อ|ผู้ติดต่อ|เบอร์โทร)ฉุกเฉิน/, /ชัก(?!ชวน|จูง)/, /เลือดออกมาก/, /เลือดไม่หยุด/,
  /หัวใจวาย/, /หัวใจหยุด/, /ปากเบี้ยว/, /แขนขาอ่อนแรง/, /พูดไม่ชัด/, /เส้นเลือดในสมอง/, /สำลัก/, /ไม่หายใจ/,
  /\bemergency\b/i, /\bunconscious\b/i, /can'?t breathe/i, /chest pain/i, /\bstroke\b/i, /\bfell\b/i, /\bcollapsed?\b/i,
];

export function isEmergency(text) {
  const t = String(text || '');
  return EMERGENCY.some((re) => re.test(t));
}

export const EMERGENCY_REPLY = [
  '🚨 ถ้าเป็นเหตุฉุกเฉิน กรุณาโทร 1669 (สายด่วนการแพทย์ฉุกเฉิน ฟรี 24 ชม.) ทันทีค่ะ',
  'ระหว่างรอ: อยู่กับผู้สูงอายุ อย่าเคลื่อนย้ายถ้าล้มแล้วเจ็บมาก ถ้าไม่หายใจและทำ CPR เป็นให้ทำตามที่เจ้าหน้าที่ 1669 บอก',
  'เราแจ้งเจ้าของให้แล้ว จะติดต่อกลับโดยเร็ว (ผู้ช่วยของเราไม่ใช่บุคลากรทางการแพทย์ และไม่ใช่บริการรถพยาบาล)',
].join('\n');

const MED_TERMS = /(กินยา|ทานยา|ใช้ยา|ยาอะไร|ยาตัวไหน|ขนาดยา|โดส|\bdose\b|ลดยา|หยุดยา|เพิ่มยา|ยาแก้|วินิจฉัย|เป็นโรค|โรคอะไร|อาการ|รักษา|ค่าน้ำตาล|น้ำตาลในเลือด|ความดัน|ผลเลือด|ผลตรวจ|ไข้|ปวด|เวียนหัว|แผล|medicine|medication|symptom|diagnos|treat)/i;
const QUESTION = /(ตอนไหน|ดี(คะ|ครับ|ไหม|มั้ย)|ไหม|มั้ย|มั๊ย|ยังไง|อย่างไร|อะไร|เท่าไหร่|เท่าไร|ดีกว่า|ควร|ได้หรือเปล่า|หรือเปล่า|รึเปล่า|แนะนำ|\?|should|what|how much|is it)/i;

const BOOKING_INTENT = /(จอง|พา(แม่|พ่อ|คุณ|ท่าน|ไป)|ไปหาหมอ|ไปโรงพยาบาล|ไปรพ|ไปตรวจ|ไปรับยา|ไปร้านยา|นัดหมอ|นัด(วัน|ครั้ง)|ผู้ช่วย)/;

/** A request for medical advice (medicine, symptoms, diagnosis, treatment) rather than a booking. */
export function isMedicalAdviceRequest(text) {
  const t = String(text || '');
  if (BOOKING_INTENT.test(t)) return false; // "พาแม่ไปตรวจความดันได้ไหม" is a booking question
  return MED_TERMS.test(t) && QUESTION.test(t);
}

export const MEDICAL_REFUSAL = 'ขออภัยค่ะ เราให้คำแนะนำเรื่องยา อาการ การวินิจฉัย หรือการรักษาไม่ได้ เพราะผู้ช่วยของเราไม่ใช่บุคลากรทางการแพทย์ ' +
  'กรุณาสอบถามแพทย์หรือเภสัชกรที่ดูแล (ถ้าฉุกเฉินโทร 1669) ' +
  'ถ้าต้องการให้ผู้ช่วยพาคุณพ่อคุณแม่ไปพบแพทย์หรือร้านยา บอกวันและสถานที่มาได้เลยค่ะ เราช่วยจองให้';

/** Model output that looks like medical advice is replaced, even if the guardrail missed it. */
const MED_OUTPUT = /(\d+\s*(มก\.?|mg|มิลลิกรัม|เม็ด|cc|ซีซี)|ควร(กิน|ทาน|ใช้|หยุด|ลด|เพิ่ม)ยา|น่าจะเป็นโรค|อาการแบบนี้(น่าจะ|คือ)|วินิจฉัยว่า)/i;
export function looksLikeMedicalAdvice(text) { return MED_OUTPUT.test(String(text || '')); }

/** Clear yes / consent for the step the bot just asked about. */
export function isAffirmative(text) {
  const t = String(text || '').trim().toLowerCase();
  if (!t || /ไม่(ยินยอม|ยืนยัน|ตกลง|เอา|ต้องการ|ใช่|แน่ใจ)|^ไม่|\bno\b|\bnot\b|don'?t/.test(t)) return false;
  return /^(ยินยอม|ยืนยัน|ตกลง|ยอมรับ|ได้|ใช่|ok|okay|โอเค|yes|confirm|agree)/.test(t) || /(ยินยอม|ยืนยัน)/.test(t);
}

// LINE-chat consent (stored with the booking). Bump the version when the text changes.
export const LINE_CONSENT_VERSION = 'line-consent-2026-12-05';
export function consentText(brand) {
  return [
    '📋 ก่อนกรอกข้อมูลการจอง กรุณาอ่านและยืนยันค่ะ',
    `1) ยอมรับเงื่อนไขบริการ (${brand.website ? 'https://' + brand.website + '/terms.html' : 'หน้าเงื่อนไขบริการบนเว็บไซต์'}) รวมถึงนโยบายยกเลิก: ยกเลิกก่อนเวลารับเกิน 24 ชม. คืนเงิน 100% ภายใน 24 ชม. คืน 50%`,
    `2) ยินยอมให้${brand.brandTh}เก็บและใช้ข้อมูลสุขภาพที่จำเป็นของผู้สูงอายุ (เช่น การเดิน การสื่อสาร โรคประจำตัว) เพื่อจัดผู้ช่วยและดูแลระหว่างนัดเท่านั้น ตามนโยบายความเป็นส่วนตัว`,
    '3) ผู้สูงอายุทราบและตกลงที่จะไปกับผู้ช่วยแล้ว',
    'ผู้ช่วยของเราไม่ใช่พยาบาล ไม่ให้ยาหรือทำหัตถการทางการแพทย์',
    'ถ้ายินยอมทั้ง 3 ข้อ พิมพ์ "ยินยอม" ค่ะ',
  ].join('\n');
}
