import axios from 'axios';
import { currentYearInJakarta, getSelectedYear } from './selectedYear.js';

// Set globally just in case other files import axios directly instead of apiClient
axios.defaults.withCredentials = true;

const apiClient = axios.create({
    baseURL: import.meta.env.VITE_API_URL,
    withCredentials: true
});

const publicSalaryEndpoints = new Set([
    '/layanan-gaji/form',
    '/layanan-gaji/antrian-publik',
    '/bendahara/antrian-gaji',
]);

// Inject auth token from localStorage as Authorization: Bearer header.
apiClient.interceptors.request.use(config => {
    const token = localStorage.getItem('poriku-auth-token');
    if (token) {
        config.headers = config.headers || {};
        config.headers['Authorization'] = `Bearer ${token}`;
    }

    // The public salary pages follow the current year independently of the staff menu.
    const year = publicSalaryEndpoints.has(config.url) ? currentYearInJakarta() : getSelectedYear();

    if (config.params) {
        config.params.year = year;
    } else {
        config.params = { year };
    }

    if (config.method === 'post' && config.data) {
        // Check if data is FormData
        if (config.data instanceof FormData) {
            config.data.set('year', year);
        } else {
            // Regular object, spread it
            config.data = { ...config.data, year };
        }
    }

    return config;
});

export default apiClient;
