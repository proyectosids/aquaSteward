import { BadRequestError } from "../../infrastructure/errors/BadRequestError";
import { roundTo1Decimal } from "../utils/number-utils";

export type AlertCondition = "lte" | "eq" | "gte";

export interface AlertRule {
    _id?: string;
    condition: AlertCondition;
    value: number;
}

// Define la estructura pura de un sensor en memoria para tipar las propiedades internas de la entidad.
export interface SensorData {
    _id?: string;
    type?: string;
    state?: boolean;
    unit?: string;
    min_value?: number;
    max_value?: number;
    alert_rules?: AlertRule[];
}

// Define los datos requeridos para construir o reconstruir la entidad, permitiendo campos autogenerados como identificadores y fechas.
export interface DepositData {
    id?: string;
    name?: string;
    ip?: string;
    capacity?: number;
    installation_height?: number;
    fill_gap?: number;
    latitude?: number;
    longitude?: number;
    owner_id?: string;
    sensors?: SensorData[];
    createdAt?: Date;
    updatedAt?: Date;
}

export default class Deposit {
    id?: string;
    name?: string;
    ip?: string;
    capacity?: number;
    installation_height?: number;
    fill_gap?: number;
    latitude?: number;
    longitude?: number;
    owner_id?: string;
    sensors: SensorData[];
    createdAt?: Date;
    updatedAt?: Date;

    constructor(data: DepositData) {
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
            const plain: SensorData = typeof (sensor as any).toObject === "function" ? (sensor as any).toObject() : sensor;
            const normalized: SensorData = { ...plain };
            if (typeof sensor.min_value === "number" && Number.isFinite(sensor.min_value)) {
                normalized.min_value = roundTo1Decimal(sensor.min_value);
            }
            if (typeof sensor.max_value === "number" && Number.isFinite(sensor.max_value)) {
                normalized.max_value = roundTo1Decimal(sensor.max_value);
            }
            if (Array.isArray(sensor.alert_rules)) {
                const seen = new Set<number>();
                normalized.alert_rules = sensor.alert_rules
                    .map((r) => ({ ...r, value: roundTo1Decimal(r.value) }))
                    .filter((r) => {
                        if (seen.has(r.value)) return false;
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



    validate(): void {
        const macRegex = /^([0-9A-Fa-f]{2}[:-]){5}([0-9A-Fa-f]{2})$|^[0-9A-Fa-f]{12}$/;
        if (!this.ip || !macRegex.test(this.ip)) {
            throw new BadRequestError("Dirección MAC inválida");
        }

        if (this.latitude == null || this.latitude < -90 || this.latitude > 90) throw new BadRequestError("Ubicación del depósito: Latitud inválida");
        if (this.longitude == null || this.longitude < -180 || this.longitude > 180) throw new BadRequestError("Ubicación del depósito: Longitud inválida");

        if (this.capacity == null || this.capacity < 0) throw new BadRequestError("La capacidad debe ser un número positivo.");
        if (this.installation_height == null || this.installation_height < 0) throw new BadRequestError("La altura de instalación debe ser un número positivo.");
        if (this.fill_gap == null || this.fill_gap < 0) throw new BadRequestError("El espacio vacío debe ser un número positivo.");
        if (!this.isSensorActive("HC-SR04") && !this.isSensorActive("PH-4502C") && !this.isSensorActive("TS300B")) throw new BadRequestError("Al menos un sensor debe estar activo");
        for (const sensor of this.sensors) {
            if (!sensor.alert_rules) continue;
            if (!Array.isArray(sensor.alert_rules) || sensor.alert_rules.length > 4) throw new BadRequestError("Cada sensor permite máximo 4 alertas personalizadas.");
            for (const rule of sensor.alert_rules) {
                if ((rule.condition !== "lte" && rule.condition !== "eq" && rule.condition !== "gte") || typeof rule.value !== "number" || !Number.isFinite(rule.value)) {
                    throw new BadRequestError("Regla de alerta inválida.");
                }
            }
        }
    }

    // Transforma los valores crudos de los sensores (fórmulas matemáticas)
    transformRawValue(sensorType: string, rawValue: number): number {
        if (sensorType === "PH-4502C") {
            const FACTOR_DIVISOR = 1.5;
            const VOLTAJE_REF_ESP = 3.3;
            const ADC_RESOLUTION = 4095.0;
            const voltajeESP = rawValue * (VOLTAJE_REF_ESP / ADC_RESOLUTION);
            const voltajeSensor = voltajeESP * FACTOR_DIVISOR;
            const currentPh = 7.0 - ((voltajeSensor - 2.5) / 0.18);
            return roundTo1Decimal(currentPh);
        }

        if (sensorType === "TS300B") {
            const ADC_LIMPIO = 1980;
            const ADC_SUCIO = 1000;
            const NTU_MAX = 3000.0;
            const currentNtu = (rawValue - ADC_SUCIO) * (0 - NTU_MAX) / (ADC_LIMPIO - ADC_SUCIO) + NTU_MAX;
            // Se limita el valor entre 0 y 3000.
            return roundTo1Decimal(Math.max(0, Math.min(NTU_MAX, currentNtu)));
        }

        if (sensorType === "HC-SR04") {
            const waterLevelCm = (this.installation_height ?? 0) - rawValue;
            const totalUsefulHeight = (this.installation_height ?? 0) - (this.fill_gap ?? 0);
            let percentage = (waterLevelCm / totalUsefulHeight) * 100;
            percentage = Math.max(0, Math.min(100, percentage));
            return roundTo1Decimal(percentage);
        }

        return roundTo1Decimal(rawValue);
    }

    // Verifica si el sensor está activo
    isSensorActive(sensorType: string): boolean {
        const sensor = this.sensors.find((sensor: SensorData) => sensor.type === sensorType);
        return sensor ? (sensor.state === true) : false;
    }
}
