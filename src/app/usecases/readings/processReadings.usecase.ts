import { IDepositRepository } from "../../../domain/repository/deposit-repository.interface";
import { roundTo1Decimal } from "../../../domain/utils/number-utils";
import { evaluateRuleTransition, getEffectiveAlertRules, getOuterExtreme } from "../../../domain/utils/threshold-utils";
import IReadingRepository from "../../../domain/repository/reading-repository.interface";
import IRealTimeGateway from "../../../domain/repository/realtime-repository.interface";
import { IReadingRawDTO, IReadingProcessedDTO } from "../../dtos/reading.dto";
import Reading from "../../../domain/entities/reading";
import NotificationModel from "../../../infrastructure/database/models/notification-model";
import UserModel from "../../../infrastructure/database/models/user-model";
import { sendPushNotification } from "../../../infrastructure/services/firebase.service";
import { Types } from "mongoose";

const TOPIC_TO_SENSOR: Record<string, string> = { "distancia": "HC-SR04", "ph": "PH-4502C", "turbidez": "TS300B" };
const SENSOR_DISPLAY_NAMES: Record<string, string> = { "HC-SR04": "🚨 Alerta de Nivel", "PH-4502C": "🚨 Alerta de pH", "TS300B": "🚨 Alerta de Turbidez" };

// Estado de cada regla, última lectura y cooldown corto por sensor en memoria.
// shortcut: en memoria se pierde al reiniciar el servidor; persistir en sensor si se escalan réplicas.
const triggeredRules = new Map<string, boolean>();
const lastValues = new Map<string, number>();
const lastSensorAlertAt = new Map<string, number>();
const SENSOR_ALERT_COOLDOWN_MS = 60_000;

interface PendingReadingBuffer {
    sum: number;
    count: number;
    lastDate: Date;
    metadata: { sensor_id: string; deposits_id: string; sensor_type: string };
    repository: IReadingRepository;
    timer: ReturnType<typeof setTimeout>;
}

// Acumula lecturas por sensor y guarda el promedio cada 10s sin frenar el tiempo real.
const PERSIST_INTERVAL_MS = 10_000;
const pendingBuffers = new Map<string, PendingReadingBuffer>();

const persistBuffer = async (key: string): Promise<void> => {
    const buffer = pendingBuffers.get(key);
    if (!buffer) return;
    pendingBuffers.delete(key);
    clearTimeout(buffer.timer);

    const avgValue = roundTo1Decimal(buffer.sum / buffer.count);
    const reading = new Reading({ date: buffer.lastDate, value: avgValue, metadata: buffer.metadata });
    reading.validate();
    await buffer.repository.saveBucket(reading);
};

// Vacía los promedios pendientes antes de apagar el servidor.
export const flushPendingReadings = async (): Promise<void> => {
    await Promise.all([...pendingBuffers.keys()].map((key) => persistBuffer(key)));
};

// Caso de uso genérico que procesa la lectura de cualquier sensor.
export default class ProcessReadingsUseCase {
    constructor(
        private depositRepository: IDepositRepository,
        private readingRepository: IReadingRepository,
        private realTimeGateway: IRealTimeGateway
    ) { }

    async execute(dto: IReadingRawDTO): Promise<IReadingProcessedDTO> {
        const sensorType = TOPIC_TO_SENSOR[dto.topicKey];
        if (!sensorType) throw new Error(`Tópico desconocido: ${dto.topicKey}`);

        const deposit = await this.depositRepository.findByIp(dto.deviceIp);
        if (!deposit) throw new Error(`Dirección MAC desconocida: ${dto.deviceIp}`);

        if (!deposit.isSensorActive(sensorType)) {
            throw new Error(`Sensor ${sensorType} en ${deposit.name} no está activo.`);
        }

        const processedValue = roundTo1Decimal(deposit.transformRawValue(sensorType, dto.rawValue));
        const sensor = deposit.sensors.find((s) => s.type === sensorType);
        const now = new Date();

        // Se emite el evento en tiempo real antes de esperar la ventana de persistencia.
        this.realTimeGateway.emitDepositUpdate(deposit.id!, dto.deviceIp, dto.topicKey, processedValue);

        // Se acumula la lectura para persistir el promedio cada 10 segundos.
        this.bufferReading(`${deposit.id}:${sensorType}`, {
            sensor_id: (sensor as any)?._id?.toString() ?? (sensor as any)?.id,
            deposits_id: deposit.id!,
            sensor_type: sensorType
        }, processedValue, now);

        // Evaluación de reglas: actualiza todas, pero emite máximo 1 alerta (la más cercana) por lectura.
        if (sensor) {
            const sensorKey = `${deposit.id}:${sensorType}`;
            const prevValue = lastValues.get(sensorKey);
            lastValues.set(sensorKey, processedValue);
            const unit = sensorType === "HC-SR04" ? "%" : (sensor.unit || "");
            const rules = getEffectiveAlertRules(sensor);
            let best: { ruleVal: number; triggerValue: number; message: string; distance: number } | null = null;
            for (let i = 0; i < rules.length; i++) {
                const rule = rules[i];
                const ruleVal = roundTo1Decimal(rule.value);
                const ruleKey = `${sensorKey}:${rule.condition}:${ruleVal}`;
                const isTriggered = triggeredRules.get(ruleKey) ?? false;
                const transition = evaluateRuleTransition(processedValue, sensorType, rule, isTriggered, deposit.name, unit, prevValue, getOuterExtreme(i, rules.length));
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

    private bufferReading(
        key: string,
        metadata: { sensor_id: string; deposits_id: string; sensor_type: string },
        value: number,
        date: Date
    ): void {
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

    private async triggerAlert(
        deposit: any,
        sensorType: string,
        sensor: any,
        value: number,
        alertMsg: string,
        tag?: string
    ): Promise<void> {
        try {
            const typeCategory = sensorType === "PH-4502C" ? "pH" : (sensorType === "TS300B" ? "Turbidez" : "Nivel");
            const notification = new NotificationModel({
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
            const depositObjectId = new Types.ObjectId(deposit.id);
            const users = await UserModel.find({
                $or: [
                    { _id: deposit.owner_id },
                    { assigned_deposits: { $elemMatch: { deposit_id: depositObjectId, status: "accepted" } } }
                ]
            });

            const tokens: string[] = [];
            for (const user of users) {
                if (user.fcmTokens && user.fcmTokens.length > 0) tokens.push(...user.fcmTokens);
            }

            if (tokens.length > 0) {
                await sendPushNotification(tokens, `${SENSOR_DISPLAY_NAMES[sensorType]}`, alertMsg, { type: "alert", depositId: deposit.id, sensorType }, tag);
            }
        } catch (error: any) {
            console.error("Error al despachar alerta de umbral:", error.message);
        }
    }
}
