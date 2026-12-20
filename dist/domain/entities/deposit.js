"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const BadRequestError_1 = require("../../infrastructure/errors/BadRequestError");
const number_utils_1 = require("../utils/number-utils");
class Deposit {
    id;
    name;
    ip;
    capacity;
    installation_height;
    fill_gap;
    latitude;
    longitude;
    owner_id;
    sensors;
    createdAt;
    updatedAt;
    constructor(data) {
        this.id = data.id;
        this.name = data.name;
        this.ip = data.ip;
        this.capacity = data.capacity;
        this.installation_height = data.installation_height;
        this.fill_gap = data.fill_gap;
        this.latitude = data.latitude;
        this.longitude = data.longitude;
        this.owner_id = data.owner_id;
        // Array de sensores con umbrales redondeados a 1 decimal y alertas ordenadas sin duplicados.
        this.sensors = (data.sensors || []).map((sensor) => {
            // Desempaqueta subdocumentos de Mongoose para no perder getters al copiar con spread.
            const plain = typeof sensor.toObject === "function" ? sensor.toObject() : sensor;
            const normalized = { ...plain };
            if (typeof sensor.min_value === "number" && Number.isFinite(sensor.min_value)) {
                normalized.min_value = (0, number_utils_1.roundTo1Decimal)(sensor.min_value);
            }
            if (typeof sensor.max_value === "number" && Number.isFinite(sensor.max_value)) {
                normalized.max_value = (0, number_utils_1.roundTo1Decimal)(sensor.max_value);
            }
            if (Array.isArray(sensor.alert_rules)) {
                const seen = new Set();
                normalized.alert_rules = sensor.alert_rules
                    .map((r) => ({ ...r, value: (0, number_utils_1.roundTo1Decimal)(r.value) }))
                    .filter((r) => {
                    if (seen.has(r.value))
                        return false;
                    seen.add(r.value);
                    return true;
                })
                    .sort((a, b) => a.value - b.value);
            }
            return normalized;
        });
        this.createdAt = data.createdAt;
        this.updatedAt = data.updatedAt;
    }
    validate() {
        const macRegex = /^([0-9A-Fa-f]{2}[:-]){5}([0-9A-Fa-f]{2})$|^[0-9A-Fa-f]{12}$/;
        if (!this.ip || !macRegex.test(this.ip)) {
            throw new BadRequestError_1.BadRequestError("Dirección MAC inválida");
        }
        if (this.latitude == null || this.latitude < -90 || this.latitude > 90)
            throw new BadRequestError_1.BadRequestError("Ubicación del depósito: Latitud inválida");
        if (this.longitude == null || this.longitude < -180 || this.longitude > 180)
            throw new BadRequestError_1.BadRequestError("Ubicación del depósito: Longitud inválida");
        if (this.capacity == null || this.capacity < 0)
            throw new BadRequestError_1.BadRequestError("La capacidad debe ser un número positivo.");
        if (this.installation_height == null || this.installation_height < 0)
            throw new BadRequestError_1.BadRequestError("La altura de instalación debe ser un número positivo.");
        if (this.fill_gap == null || this.fill_gap < 0)
            throw new BadRequestError_1.BadRequestError("El espacio vacío debe ser un número positivo.");
        if (!this.isSensorActive("HC-SR04") && !this.isSensorActive("PH-4502C") && !this.isSensorActive("TS300B"))
            throw new BadRequestError_1.BadRequestError("Al menos un sensor debe estar activo");
        for (const sensor of this.sensors) {
            if (!sensor.alert_rules)
                continue;
            if (!Array.isArray(sensor.alert_rules) || sensor.alert_rules.length > 4)
                throw new BadRequestError_1.BadRequestError("Cada sensor permite máximo 4 alertas personalizadas.");
            for (const rule of sensor.alert_rules) {
                if ((rule.condition !== "lte" && rule.condition !== "eq" && rule.condition !== "gte") || typeof rule.value !== "number" || !Number.isFinite(rule.value)) {
                    throw new BadRequestError_1.BadRequestError("Regla de alerta inválida.");
                }
            }
        }
    }
    // Transforma los valores crudos de los sensores (fórmulas matemáticas)
    transformRawValue(sensorType, rawValue) {
        if (sensorType === "PH-4502C") {
            const FACTOR_DIVISOR = 1.5;
            const VOLTAJE_REF_ESP = 3.3;
            const ADC_RESOLUTION = 4095.0;
            const voltajeESP = rawValue * (VOLTAJE_REF_ESP / ADC_RESOLUTION);
            const voltajeSensor = voltajeESP * FACTOR_DIVISOR;
            const currentPh = 7.0 - ((voltajeSensor - 2.5) / 0.18);
            return (0, number_utils_1.roundTo1Decimal)(currentPh);
        }
        if (sensorType === "TS300B") {
            const ADC_LIMPIO = 1980;
            const ADC_SUCIO = 1000;
            const NTU_MAX = 3000.0;
            const currentNtu = (rawValue - ADC_SUCIO) * (0 - NTU_MAX) / (ADC_LIMPIO - ADC_SUCIO) + NTU_MAX;
            // Se limita el valor entre 0 y 3000.
            return (0, number_utils_1.roundTo1Decimal)(Math.max(0, Math.min(NTU_MAX, currentNtu)));
        }
        if (sensorType === "HC-SR04") {
            const waterLevelCm = (this.installation_height ?? 0) - rawValue;
            const totalUsefulHeight = (this.installation_height ?? 0) - (this.fill_gap ?? 0);
            let percentage = (waterLevelCm / totalUsefulHeight) * 100;
            percentage = Math.max(0, Math.min(100, percentage));
            return (0, number_utils_1.roundTo1Decimal)(percentage);
        }
        return (0, number_utils_1.roundTo1Decimal)(rawValue);
    }
    // Verifica si el sensor está activo
    isSensorActive(sensorType) {
        const sensor = this.sensors.find((sensor) => sensor.type === sensorType);
        return sensor ? (sensor.state === true) : false;
    }
}
exports.default = Deposit;
