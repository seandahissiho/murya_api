import {ensureQdrantCollection} from "../../config/qdrant";

export const initKbCollections = async () => {
    try {
        const ready = await ensureQdrantCollection();
        if (!ready) {
            console.warn("[kb] Qdrant indisponible au démarrage, les fonctionnalités KB resteront en mode dégradé.");
            return false;
        }

        return true;
    } catch (error) {
        console.warn("[kb] Impossible d'initialiser Qdrant au démarrage, poursuite en mode dégradé.", error);
        return false;
    }
};
