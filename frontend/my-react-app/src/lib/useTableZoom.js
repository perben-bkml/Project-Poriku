import { useContext, useEffect, useState } from "react";
import { AuthContext } from "./AuthContext.jsx";

export const MIN_ZOOM = 30;
export const MAX_ZOOM = 160;
export const DEFAULT_ZOOM = 100;
export const ZOOM_STEP = 10;

function readZoom(key) {
    if (!key) return null;
    try {
        const zoom = Number(localStorage.getItem(key));
        return zoom >= MIN_ZOOM && zoom <= MAX_ZOOM && zoom % ZOOM_STEP === 0 ? zoom : null;
    } catch {
        return null;
    }
}

function getPreference(key) {
    const savedZoom = readZoom(key);
    return { key, zoom: savedZoom ?? DEFAULT_ZOOM, locked: savedZoom !== null, saveError: false };
}

export default function useTableZoom(tableId) {
    const { user } = useContext(AuthContext) ?? {};
    const key = tableId && user?.id != null
        ? `poriku-table-zoom:${JSON.stringify([String(user.id), tableId])}`
        : null;
    const [preference, setPreference] = useState(() => getPreference(key));
    if (preference.key !== key) setPreference(getPreference(key));

    useEffect(() => {
        if (!key) return;

        function syncPreference(event) {
            if (event.key !== key && event.key !== null) return;
            const savedZoom = readZoom(key);
            setPreference(current => ({
                key,
                zoom: savedZoom ?? current.zoom,
                locked: savedZoom !== null,
                saveError: false,
            }));
        }
        window.addEventListener("storage", syncPreference);
        return () => window.removeEventListener("storage", syncPreference);
    }, [key]);

    function updateZoom(zoom, locked) {
        try {
            if (key && locked) localStorage.setItem(key, String(zoom));
            else if (key && preference.locked) localStorage.removeItem(key);
        } catch {
            setPreference({ ...preference, zoom, saveError: true });
            return;
        }
        setPreference({ key, zoom, locked, saveError: false });
    }

    return {
        zoom: preference.zoom,
        locked: preference.locked,
        saveError: preference.saveError,
        canLock: key !== null,
        onChange: zoom => updateZoom(zoom, preference.locked),
        onToggleLock: () => { if (key) updateZoom(preference.zoom, !preference.locked); },
    };
}
