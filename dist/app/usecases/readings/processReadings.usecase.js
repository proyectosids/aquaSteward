"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.flushPendingReadings = void 0;
const number_utils_1 = require("../../../domain/utils/number-utils");
const threshold_utils_1 = require("../../../domain/utils/threshold-utils");
const reading_1 = __importDefault(require("../../../domain/entities/reading"));
const notification_model_1 = __importDefault(require("../../../infrastructure/database/models/notification-model"));
const user_model_1 = __importDefault(require("../../../infrastructure/database/models/user-model"));
const firebase_service_1 = require("../../../infrastructure/services/firebase.service");
const mongoose_1 = require("mongoose");
const TOPIC_TO_SENSOR = { "distancia": "HC-SR04", "ph": "PH-4502C", "turbidez": "TS300B" };
const SENSOR_DISPLAY_NAMES = { "HC-SR04": "🚨 Alerta de Nivel", "PH-4502C": "🚨 Alerta de pH", "TS300B": "🚨 Alerta de Turbidez" };
// Estado de cada regla, última lectura y cooldown corto por sensor en memoria.
// shortcut: en memoria se pierde al reiniciar el servidor; persistir en sensor si se escalan réplicas.
const triggeredRules = new Map();
const lastValues = new Map();
const lastSensorAlertAt = new Map();
const SENSOR_ALERT_COOLDOWN_MS = 60_000;
// Acumula lecturas por sensor y guarda el promedio cada 10s sin frenar el tiempo real.
const PERSIST_INTERVAL_MS = 10_000;
const pendingBuffers = new Map();
const persistBuffer = async (key) => {
    const buffer = pendingBuffers.get(key);
    if (!buffer)
        return;
    pendingBuffers.delete(key);
    clearTimeout(buffer.timer);
    const avgValue = (0, number_utils_1.roundTo1Decimal)(buffer.sum / buffer.count);
    const reading = new reading_1.default({ date: buffer.lastDate, value: avgValue, metadata: buffer.metadata });
    reading.validate();
    await buffer.repository.saveBucket(reading);
};
// Vacía los promedios pendientes antes de apagar el servidor.
const flushPendingReadings = async () => {
    await Promise.all([...pendingBuffers.keys()].map((key) => persistBuffer(key)));
};
exports.flushPendingReadings = flushPendingReadings;
// Caso de uso genérico que procesa la lectura de cualquier sensor.
class ProcessReadingsUseCase {
    depositRepository;
    readingRepository;
    realTimeGateway;
    constructor(depositRepository, readingRepository, realTimeGateway) {
        this.depositRepository = depositRepository;
        this.readingRepository = readingRepository;
        this.realTimeGateway = realTimeGateway;
    }
    async execute(dto) {
        const sensorType = TOPIC_TO_SENSOR[dto.topicKey];
        if (!sensorType)
            throw new Error(`Tópico desconocido: ${dto.topicKey}`);
        const deposit = await this.depositRepository.findByIp(dto.deviceIp);
        if (!deposit)
            throw new Error(`Dirección MAC desconocida: ${dto.deviceIp}`);
        if (!deposit.isSensorActive(sensorType)) {
            throw new Error(`Sensor ${sensorType} en ${deposit.name} no está activo.`);
        }
        const processedValue = (0, number_utils_1.roundTo1Decimal)(deposit.transformRawValue(sensorType, dto.rawValue));
        const sensor = deposit.sensors.find((s) => s.type === sensorType);
        const now = new Date();
        // Se emite el evento en tiempo real antes de esperar la ventana de persistencia.
        this.realTimeGateway.emitDepositUpdate(deposit.id, dto.deviceIp, dto.topicKey, processedValue);
        // Se acumula la lectura para persistir el promedio cada 10 segundos.
        this.bufferReading(`${deposit.id}:${sensorType}`, {
            sensor_id: sensor?._id?.toString() ?? sensor?.id,
            deposits_id: deposit.id,
            sensor_type: sensorType
        }, processedValue, now);
        // Evaluación de reglas: actualiza todas, pero emite máximo 1 alerta (la más cercana) por lectura.
        if (sensor) {
            const sensorKey = `${deposit.id}:${sensorType}`;
            const prevValue = lastValues.get(sensorKey);
            lastValues.set(sensorKey, processedValue);
            const unit = sensorType === "HC-SR04" ? "%" : (sensor.unit || "");
            const rules = (0, threshold_utils_1.getEffectiveAlertRules)(sensor);
            let best = null;
            for (let i = 0; i < rules.length; i++) {
                const rule = rules[i];
                const ruleVal = (0, number_utils_1.roundTo1Decimal)(rule.value);
                const ruleKey = `${sensorKey}:${rule.condition}:${ruleVal}`;
                const isTriggered = triggeredRules.get(ruleKey) ?? false;
                const transition = (0, threshold_utils_1.evaluateRuleTransition)(processedValue, sensorType, rule, isTriggered, deposit.name, unit, prevValue, (0, threshold_utils_1.getOuterExtreme)(i, rules.length));
                triggeredRules.set(ruleKey, transition.nextTriggered);
                if (transition.shouldNotify) {
                    const distance = Math.abs(processedValue - ruleVal);
                    if (!best || distance < best.distance) {
                        best = { ruleVal, triggerValue: transition.triggerValue, message: transition.message, distance };
                    }
                }
            }
            if (best) {
                const nowMs = Date.now();
                if (nowMs - (lastSensorAlertAt.get(sensorKey) ?? 0) >= SENSOR_ALERT_COOLDOWN_MS) {
                    lastSensorAlertAt.set(sensorKey, nowMs);
                    await this.triggerAlert(deposit, sensorType, sensor, best.triggerValue, best.message, `${sensorKey}:${best.ruleVal}`);
                }
            }
        }
        return { sensorType, deviceIp: dto.deviceIp, processedValue };
    }
    bufferReading(key, metadata, value, date) {
        const existing = pendingBuffers.get(key);
        if (existing) {
            existing.sum += value;
            existing.count += 1;
            existing.lastDate = date;
            return;
        }
        const timer = setTimeout(() => {
            void persistBuffer(key).catch((err) => console.error("Error al persistir promedio:", err.message));
        }, PERSIST_INTERVAL_MS);
        timer.unref?.();
        pendingBuffers.set(key, { sum: value, count: 1, lastDate: date, metadata, repository: this.readingRepository, timer });
    }
    async triggerAlert(deposit, sensorType, sensor, value, alertMsg, tag) {
        try {
            const typeCategory = sensorType === "PH-4502C" ? "pH" : (sensorType === "TS300B" ? "Turbidez" : "Nivel");
            const notification = new notification_model_1.default({
                generation_date: new Date(),
                state: "activa",
                title: SENSOR_DISPLAY_NAMES[sensorType],
                type: typeCategory,
                description: alertMsg,
                sensor_id: sensor._id || sensor.id,
                deposit_id: deposit.id,
                reading_trigger: { value, date: new Date() }
            });
            await notification.save();
            // Se usa $elemMatch para garantizar que deposit_id y status coincidan en el mismo elemento.
            const depositObjectId = new mongoose_1.Types.ObjectId(deposit.id);
            const users = await user_model_1.default.find({
                $or: [
                    { _id: deposit.owner_id },
                    { assigned_deposits: { $elemMatch: { deposit_id: depositObjectId, status: "accepted" } } }
                ]
            });
            const tokens = [];
            for (const user of users) {
                if (user.fcmTokens && user.fcmTokens.length > 0)
                    tokens.push(...user.fcmTokens);
            }
            if (tokens.length > 0) {
                await (0, firebase_service_1.sendPushNotification)(tokens, `${SENSOR_DISPLAY_NAMES[sensorType]}`, alertMsg, { type: "alert", depositId: deposit.id, sensorType }, tag);
            }
        }
        catch (error) {
            console.error("Error al despachar alerta de umbral:", error.message);
        }
    }
}
exports.default = ProcessReadingsUseCase;
