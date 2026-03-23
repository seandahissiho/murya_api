import { Router } from "express";
import * as jobControllers from "../controllers/jobs.controllers";
import {requireAdminOrInternalApiKey} from "../utils/common";

const router = Router();

router.post('/:slug/positioning-quizzes', requireAdminOrInternalApiKey, jobControllers.savePositioningQuizzesForJobFamily);

export default router;
