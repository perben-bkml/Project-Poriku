import { useContext, useLayoutEffect, useState } from "react";
import { AuthContext } from "./AuthContext.jsx";

// The login owns the filters so they survive list remounts and are cleared with the session.
const filtersByUser = new WeakMap();

export default function useMenuFilter(key, initialValue) {
    const { user } = useContext(AuthContext);
    const [value, setValue] = useState(() => {
        const filters = filtersByUser.get(user);
        if (filters?.has(key)) return filters.get(key);
        return typeof initialValue === "function" ? initialValue() : initialValue;
    });

    useLayoutEffect(() => {
        if (!user) return;
        let filters = filtersByUser.get(user);
        if (!filters) {
            filters = new Map();
            filtersByUser.set(user, filters);
        }
        filters.set(key, value);
    }, [user, key, value]);

    return [value, setValue];
}
