import React, { createContext, useCallback, useEffect, useState } from "react";
import apiClient from "./apiClient";
import { restoreSelectedYear } from "./selectedYear.js";

export const AuthContext = createContext();

export function AuthProvider({children}) {
    const [isAuthenticated, setIsAuthenticated] = useState(false);
    const [user, setAuthenticatedUser] = useState(null);
    const [isLoading, setIsLoading] = useState(true);

    const setUser = useCallback((nextUser) => {
        restoreSelectedYear(nextUser?.role);
        setAuthenticatedUser(nextUser);
    }, []);

    useEffect(() => {
        async function checkAuth() {
            try {
                const response = await apiClient.get('/check-auth', { withCredentials: true });
                if (response.status === 200) {
                    setUser(response.data.user);
                    setIsAuthenticated(true);
                }
            } catch {
                setIsAuthenticated(false);
                setUser(null);
            } finally {
                setIsLoading(false);
            }
        }
        checkAuth();
    }, [setUser]);

    //Logout functin
    async function logout() {
        try {
            await apiClient.post('/logout', {}, { withCredentials: true });
            setIsAuthenticated(false);
            setUser(null);
            localStorage.removeItem("selectedButtonBendahara");
            localStorage.removeItem("selectedButtonVerif")//remove button select data
            localStorage.removeItem("poriku-selected-year"); // Clear year selection
            localStorage.removeItem("poriku-auth-token"); // Clear JWT so Safari stops sending it
        } catch (error) {
            console.log("Logout failed:", error);
        }
    }

    return (
        <AuthContext.Provider value={{ isAuthenticated, setIsAuthenticated, user, setUser, isLoading, logout }}>
            {children}
        </AuthContext.Provider>
    )
}
