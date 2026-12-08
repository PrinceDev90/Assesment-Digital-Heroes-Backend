import { Router } from "express";
import { getAllDivisions, getDivisionById, getGalleryItems } from "../services/catalogService.js";

const router = Router();

// GET /api/catalog/divisions
router.get("/divisions", async (req, res, next) => {
  try {
    const divisions = await getAllDivisions();
    res.json({ divisions });
  } catch (err) {
    next(err);
  }
});

// GET /api/catalog/divisions/:id
router.get("/divisions/:id", async (req, res, next) => {
  try {
    const division = await getDivisionById(req.params.id);
    if (!division) {
      return res.status(404).json({ error: "Not Found", message: "Division not found." });
    }
    return res.json({ division });
  } catch (err) {
    return next(err);
  }
});

// GET /api/catalog/gallery?divisionId=
router.get("/gallery", async (req, res, next) => {
  try {
    const items = await getGalleryItems(req.query.divisionId);
    res.json({ gallery: items });
  } catch (err) {
    next(err);
  }
});

export default router;
