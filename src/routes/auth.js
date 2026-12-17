import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { authenticateAdminUser, requireAdmin, signAdminToken } from "../middleware/auth.js";

const router = Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { ok: false, error: "Too many login attempts. Try again shortly." },
});

const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  passcode: z.string().min(1).max(200),
});

router.post("/login", authLimiter, async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ ok: false, error: "Enter a valid email and passcode." });
    }

    const result = await authenticateAdminUser(parsed.data.email, parsed.data.passcode);
    if (!result.ok) {
      return res.status(result.status).json({ ok: false, error: result.error });
    }

    const token = signAdminToken(result.user);
    return res.json({
      ok: true,
      token,
      user: result.user,
    });
  } catch (error) {
    return next(error);
  }
});

router.get("/me", requireAdmin, (req, res) => {
  res.json({ ok: true, user: req.adminUser });
});

export default router;
