import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { supabase } from "@/lib/supabase";

// Receives a shoot brief from Staff by Kel after Kel approves a content idea there.
// It only adds a row to Shoot Briefs (status "new"); nothing is generated, scripted, or posted.
//
// Auth: `Authorization: Bearer $BRIEF_IMPORT_SECRET`. proxy.ts lets this one route skip the
// dashboard password, so the secret check here is the lock. It fails closed when unset.
// Safe to call twice: a brief already imported for the same approval is returned, not copied.

export const maxDuration = 300;

const PLATFORMS = ["instagram", "youtube", "tiktok", "linkedin"] as const;
const FORMATS = ["reel", "carousel", "image", "short", "video", "post"] as const;

interface ImportedBrief {
  staff_approval_id: string;
  platform: (typeof PLATFORMS)[number];
  format: (typeof FORMATS)[number];
  hook: string;
  angle: string;
  talking_points: string[];
  cta?: string;
  evidence: Array<{ title: string; why: string }>;
}

function authorized(header: string | null): boolean {
  const secret = process.env.BRIEF_IMPORT_SECRET;
  if (!secret || secret.length < 32 || !header) return false;
  const given = Buffer.from(header);
  const expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const text = (v: unknown, max: number): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= max;

/** Checks the body by hand (this repo has no schema library). Returns null if anything is off. */
function parse(body: unknown): ImportedBrief | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (!text(b.staff_approval_id, 64) || !/^[0-9a-f-]{36}$/i.test(b.staff_approval_id)) return null;
  if (!PLATFORMS.includes(b.platform as ImportedBrief["platform"])) return null;
  if (!FORMATS.includes(b.format as ImportedBrief["format"])) return null;
  if (!text(b.hook, 200) || !text(b.angle, 500)) return null;
  if (!Array.isArray(b.talking_points) || b.talking_points.length < 1 || b.talking_points.length > 6) return null;
  if (!b.talking_points.every((t) => text(t, 300))) return null;
  if (b.cta !== undefined && !text(b.cta, 200)) return null;
  if (!Array.isArray(b.evidence) || b.evidence.length < 1 || b.evidence.length > 4) return null;
  const evidence: ImportedBrief["evidence"] = [];
  for (const e of b.evidence) {
    if (!e || typeof e !== "object") return null;
    const { title, why } = e as Record<string, unknown>;
    if (!text(title, 300) || !text(why, 300)) return null;
    evidence.push({ title, why });
  }
  return {
    staff_approval_id: b.staff_approval_id.toLowerCase(),
    platform: b.platform as ImportedBrief["platform"],
    format: b.format as ImportedBrief["format"],
    hook: b.hook,
    angle: b.angle,
    talking_points: b.talking_points as string[],
    ...(b.cta ? { cta: b.cta as string } : {}),
    evidence,
  };
}

export async function POST(req: Request) {
  if (!authorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const brief = parse(raw);
  if (!brief) return NextResponse.json({ error: "Invalid brief" }, { status: 400 });

  // Already imported? Return the existing row instead of making a second one.
  const { data: existing, error: findError } = await supabase
    .from("content_briefs")
    .select("id")
    .eq("story->>staff_approval_id", brief.staff_approval_id)
    .maybeSingle();
  if (findError) return NextResponse.json({ error: findError.message }, { status: 500 });
  if (existing) return NextResponse.json({ success: true, brief_id: existing.id, duplicate: true });

  const { data: row, error } = await supabase
    .from("content_briefs")
    .insert({
      story: {
        title: brief.hook,
        source: "Staff by Kel",
        summary: brief.angle,
        staff_approval_id: brief.staff_approval_id,
        platform: brief.platform,
        format: brief.format,
      },
      hook: brief.hook,
      angle: brief.angle,
      talking_points: brief.talking_points,
      key_facts: brief.evidence.map((e) => `${e.title}: ${e.why}`),
      cta: brief.cta ?? null,
      visual_idea: null,
      status: "new",
    })
    .select("id")
    .maybeSingle();
  if (error || !row) return NextResponse.json({ error: error?.message ?? "Insert failed" }, { status: 500 });

  return NextResponse.json({ success: true, brief_id: row.id }, { status: 201 });
}
