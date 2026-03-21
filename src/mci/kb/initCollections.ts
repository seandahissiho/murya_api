import {ensureQdrantCollection} from "../../config/qdrant";

export const initKbCollections = async () => {
    const ready = await ensureQdrantCollection();
    if (!ready) {
        throw new Error("Qdrant is required for KB features but could not be initialized.");
    }
};
