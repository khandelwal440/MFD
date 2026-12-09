// Input rules for investor self-signup. Pure functions so they can be tested
// and reused by the API route.

export interface SignupInput {
  name: string;
  email: string;
  mobile: string; // normalised to +91XXXXXXXXXX
  password: string;
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;

export function normaliseIndianMobile(raw: string): string | null {
  const digits = raw.replace(/[\s()-]/g, "").replace(/^(\+91|0091|91(?=\d{10}$)|0(?=\d{10}$))/, "");
  return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : null;
}

export function passwordProblem(pw: string): string | null {
  if (pw.length < 8) return "Use at least 8 characters for your password.";
  if (pw.length > 128) return "Use 128 characters or fewer for your password.";
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return "Your password needs at least one letter and one number.";
  return null;
}

export function validateSignup(body: Record<string, unknown>): { ok: true; value: SignupInput } | { ok: false; field: string; message: string } {
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : "");
  const name = str("name").trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 80) return { ok: false, field: "name", message: "Enter your full name as on your PAN." };

  const email = str("email").trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email)) return { ok: false, field: "email", message: "Enter a valid email address." };

  const mobile = normaliseIndianMobile(str("mobile"));
  if (!mobile) return { ok: false, field: "mobile", message: "Enter a 10-digit Indian mobile number." };

  const password = str("password");
  const pwErr = passwordProblem(password);
  if (pwErr) return { ok: false, field: "password", message: pwErr };
  if (str("confirmPassword") !== password) return { ok: false, field: "confirmPassword", message: "The passwords don't match." };

  if (body.consent !== true) return { ok: false, field: "consent", message: "Please agree to the terms and privacy notice to continue." };

  return { ok: true, value: { name, email, mobile, password } };
}
