import { DemoRegistration, Scanner } from "../models.js";
import { newPassToken } from "./pass.js";

// Made-up participants for showing the gate scanning to the organisers before the conference.
// They live in their own collection (DemoRegistration) and are numbered DEMO-0001 and up, so a demo can
// never touch a real registration, be counted in the real attendance, or be mistaken for one on screen.

// The code for the demo scanner login. Fixed and easy to read out to a room.
export const DEMO_CODE = "DEMO24";
export const DEMO_SCANNER = "Demo scanner";

const PEOPLE = [
  ["Dr. Ramesh Patel", "principal", "Ahmedabad", "college", "Shri M. P. Arts College", "Ahmedabad"],
  ["Dr. Meena Joshi", "professor", "Rajkot", "university", "Department of Chemistry", "Saurashtra University, Rajkot"],
  ["Prof. Kiran Shah", "associate_professor", "Surat", "college", "Department of Commerce", "Surat"],
  ["Dr. Anita Desai", "assistant_professor", "Vadodara", "university", "Department of Physics", "M. S. University, Vadodara"],
  ["Shri Jignesh Trivedi", "assistant_professor", "Bhavnagar", "college", "Shri Swaminarayan College", "Bhavnagar"],
  ["Dr. Falguni Mehta", "professor", "Gandhinagar", "university", "Department of Education", "Gandhinagar"],
  ["Prof. Hardik Vyas", "teaching_assistant", "Junagadh", "college", "Department of Mathematics", "Junagadh"],
  // The last one is left unverified on purpose, to show a pass being refused at the gate.
  ["Shri Nilesh Rana", "assistant_professor", "Mehsana", "college", "Shri H. K. College", "Mehsana"],
];

// Wipes any earlier demo and lays out a fresh one: everybody un-scanned, ready to show.
export async function resetDemo() {
  await Promise.all([DemoRegistration.deleteMany({}), Scanner.deleteMany({ demo: true })]);

  const people = PEOPLE.map(([fullName, designation, district, cadre, department, city], i) => ({
    regNo: `DEMO-${String(i + 1).padStart(4, "0")}`,
    fullName,
    designation,
    district,
    cadre,
    department,
    institution: `${department}\n${city}`,
    mobile: `98${String(76500000 + i)}`,
    // The last sample is pending, so the organisers can see a red "NOT CONFIRMED" screen too.
    status: i === PEOPLE.length - 1 ? "pending" : "verified",
    pass: { token: newPassToken(), issuedAt: new Date() },
  }));

  const [created, scanner] = await Promise.all([
    DemoRegistration.insertMany(people),
    Scanner.create({ name: DEMO_SCANNER, code: DEMO_CODE, demo: true, active: true }),
  ]);
  return { participants: created, scanner };
}

export async function clearDemo() {
  await Promise.all([DemoRegistration.deleteMany({}), Scanner.deleteMany({ demo: true })]);
}

// Everything the demo page needs to put on screen, including the pass tokens so it can draw the QR codes.
export async function demoState() {
  const [participants, scanner] = await Promise.all([
    DemoRegistration.find().sort({ regNo: 1 }).lean(),
    Scanner.findOne({ demo: true }).lean(),
  ]);
  const verified = participants.filter((p) => p.status === "verified");
  return {
    ready: participants.length > 0,
    code: scanner?.code || DEMO_CODE,
    participants: participants.map((p) => ({
      regNo: p.regNo,
      fullName: p.fullName,
      district: p.district,
      department: p.department,
      status: p.status,
      token: p.pass?.token,
      checkIn: p.checkIn?.at ? { at: p.checkIn.at, byName: p.checkIn.byName, mode: p.checkIn.mode } : null,
    })),
    summary: {
      verified: verified.length,
      arrived: verified.filter((p) => p.checkIn?.at).length,
      notArrived: verified.filter((p) => !p.checkIn?.at).length,
    },
  };
}
