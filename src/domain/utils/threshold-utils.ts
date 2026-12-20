import { AlertRule, SensorData } from "../entities/deposit";
import { roundTo1Decimal, formatCleanNumber } from "./number-utils";

export interface ThresholdEvaluationResult {
    isTriggered: boolean;
    type: "min" | "max" | "normal";
    message: string;
    triggerValue: number;
}

export interface RuleTransitionResult {
    shouldNotify: boolean;
    nextTriggered: boolean;
    message: string;
    triggerValue: number;
}

// Banda muerta por sensor para evitar alertas repetidas por ruido alrededor del umbral.
export const getSensorHysteresis = (sensorType: string, ruleValue: number): number => {
    if (sensorType === "HC-SR04") return 3;
    if (sensorType === "PH-4502C") return 0.2;
    if (sensorType === "TS300B") return Math.max(5, Math.abs(ruleValue) * 0.05);
    return 0;
};

// Tolerancia máxima de cercanía para considerar coherente un cruce de regla.
export const getSensorProximity = (sensorType: string, ruleValue: number): number => {
    if (sensorType === "HC-SR04") return 5;
    if (sensorType === "PH-4502C") return 0.5;
    if (sensorType === "TS300B") return Math.max(25, Math.abs(ruleValue) * 0.15);
    return 0;
};

// Identifica si la regla ocupa un extremo de la lista ordenada para proteger alertas críticas.
export const getOuterExtreme = (index: number, total: number): "min" | "max" | "both" | undefined => {
    if (total <= 1) return "both";
    if (index === 0) return "min";
    if (index === total - 1) return "max";
    return undefined;
};

// Usa las reglas personalizadas o deriva límites desde min_value/max_value por compatibilidad.
export const getEffectiveAlertRules = (sensor: Pick<SensorData, "min_value" | "max_value" | "alert_rules">): AlertRule[] => {
    if (sensor.alert_rules && sensor.alert_rules.length > 0) return [...sensor.alert_rules].sort((a, b) => a.value - b.value);
    const rules: AlertRule[] = [];
    if (sensor.min_value !== undefined) rules.push({ condition: "lte", value: sensor.min_value });
    if (sensor.max_value !== undefined) rules.push({ condition: "gte", value: sensor.max_value });
    return rules.sort((a, b) => a.value - b.value);
};

// Evalúa la transición de una regla con cercanía coherente, protección de extremos e histéresis.
export const evaluateRuleTransition = (
    value: number,
    sensorType: string,
    rule: AlertRule,
    isTriggered: boolean,
    depositName: string = "",
    unit: string = "",
    prevValue?: number,
    outerExtreme?: "min" | "max" | "both"
): RuleTransitionResult => {
    const valRounded = roundTo1Decimal(value);
    const prevRounded = prevValue !== undefined ? roundTo1Decimal(prevValue) : undefined;
    const ruleVal = roundTo1Decimal(rule.value);
    const hysteresis = getSensorHysteresis(sensorType, ruleVal);

    if (!isTriggered) {
        const proximity = getSensorProximity(sensorType, ruleVal);
        const crossed = prevRounded !== undefined && (
            (prevRounded < ruleVal && valRounded >= ruleVal) ||
            (prevRounded > ruleVal && valRounded <= ruleVal)
        );
        const nearCross = crossed && Math.abs(valRounded - ruleVal) <= proximity;
        const lowExtreme = (outerExtreme === "min" || outerExtreme === "both") && valRounded < ruleVal && (prevRounded === undefined || prevRounded > ruleVal);
        const highExtreme = (outerExtreme === "max" || outerExtreme === "both") && valRounded > ruleVal && (prevRounded === undefined || prevRounded < ruleVal);
        const hit = rule.condition === "eq"
            ? (valRounded === ruleVal || nearCross || lowExtreme || highExtreme)
            : (rule.condition === "lte" ? valRounded <= ruleVal : valRounded >= ruleVal);
        if (!hit) return { shouldNotify: false, nextTriggered: false, message: "", triggerValue: valRounded };
        const unitStr = unit ? ` ${unit}` : "";
        const formattedRule = formatCleanNumber(ruleVal);
        const formattedVal = formatCleanNumber(valRounded);
        const detail = valRounded === ruleVal ? "" : ` (actual: ${formattedVal}${unitStr})`;
        return {
            shouldNotify: true,
            nextTriggered: true,
            message: `${depositName} alcanzó ${formattedRule}${unitStr}${detail}`,
            triggerValue: valRounded
        };
    }

    const recovered = rule.condition === "eq"
        ? Math.abs(valRounded - ruleVal) >= Math.max(hysteresis, 0.1)
        : (rule.condition === "lte" ? valRounded >= ruleVal + hysteresis : valRounded <= ruleVal - hysteresis);
    return { shouldNotify: false, nextTriggered: !recovered, message: "", triggerValue: valRounded };
};

// Evalúa de forma inclusiva si una lectura alcanza o rebasa el umbral de un sensor.
export const evaluateThreshold = (
    value: number,
    minVal?: number,
    maxVal?: number,
    depositName: string = "",
    unit: string = ""
): ThresholdEvaluationResult => {
    const valRounded = roundTo1Decimal(value);
    const formattedVal = formatCleanNumber(valRounded);
    const unitStr = unit ? ` ${unit}` : "";

    if (minVal !== undefined && valRounded <= minVal) {
        const formattedMin = formatCleanNumber(minVal);
        const action = valRounded === minVal ? "alcanzó el mínimo" : "bajó del mínimo";
        return {
            isTriggered: true,
            type: "min",
            message: `${depositName} ${action}: ${formattedVal}/${formattedMin}${unitStr}`,
            triggerValue: valRounded
        };
    }

    if (maxVal !== undefined && valRounded >= maxVal) {
        const formattedMax = formatCleanNumber(maxVal);
        const action = valRounded === maxVal ? "alcanzó el máximo" : "superó el máximo";
        return {
            isTriggered: true,
            type: "max",
            message: `${depositName} ${action}: ${formattedVal}/${formattedMax}${unitStr}`,
            triggerValue: valRounded
        };
    }

    return { isTriggered: false, type: "normal", message: "", triggerValue: valRounded };
};
