import type { Request } from "express";

export const urlOf = (req: Request): string =>
  `${req.protocol}://${req.get("host") ?? "localhost"}${req.originalUrl}`;
