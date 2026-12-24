import { useEffect, useLayoutEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";

// Keep row data in memory for this login, including when navigating across dashboards.
const detailsByUser = new WeakMap();

export default function useMenuHistory({ user, canOpen, defaultMenu, storageKey, detailParents }) {
    const location = useLocation();
    const navigate = useNavigate();
    const activeLocation = useRef(null);
    const { menu, detailId, previousMenu } = location.state ?? {};
    const detail = detailsByUser.get(user)?.get(detailId);
    const parent = Object.hasOwn(detailParents, menu) ? detailParents[menu] : undefined;
    const storedMenu = localStorage.getItem(storageKey);
    const fallbackMenu = canOpen(storedMenu) && !Object.hasOwn(detailParents, storedMenu) ? storedMenu : defaultMenu;
    const selectedMenu = canOpen(menu)
        ? (parent && !detail ? (canOpen(parent) ? parent : fallbackMenu) : menu)
        : fallbackMenu;

    useLayoutEffect(() => {
        activeLocation.current = location;
        return () => { activeLocation.current = null; };
    }, [location]);

    useEffect(() => {
        if (selectedMenu && selectedMenu !== menu) {
            navigate(location, { replace: true, state: { menu: selectedMenu } });
        }
    }, [location, menu, navigate, selectedMenu]);

    function openMenu(nextMenu, rowData, fromSidebar = false) {
        if (activeLocation.current !== location || nextMenu === selectedMenu || !canOpen(nextMenu)) return;

        if (rowData == null && !fromSidebar && nextMenu === previousMenu) {
            navigate(-1);
            return;
        }

        const state = { menu: nextMenu, previousMenu: selectedMenu };
        if (rowData != null) {
            let details = detailsByUser.get(user);
            if (!details) {
                details = new Map();
                detailsByUser.set(user, details);
            }
            state.detailId = crypto.getRandomValues(new Uint32Array(4)).join("-");
            details.set(state.detailId, rowData);
        }
        if (fromSidebar) localStorage.setItem(storageKey, nextMenu);
        navigate(location, { state });
    }

    return { selectedMenu, detail, openMenu };
}
