import { z } from "zod";
import { uuidSchema } from "./common.js";

export const sourceSubmitBody = z.object({
  url: z.string().url(),
  title: z.string().optional(),
  content: z.string().optional(),
  // The most of the nodes the reading brings in to assess, on the
  // submitter's orders, once the document is read (source-follow-service.ts).
  assess_claims: z.number().int().min(0).max(25).optional(),
});

export const sourceSubmitResponse = z.object({
  source_id: uuidSchema,
  job_id: uuidSchema,
  status: z.literal("queued"),
});
