"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.evaluateThreshold = exports.evaluateRuleTransition = exports.getEffectiveAlertRules = exports.getOuterExtreme = exports.getSensorProximity = exports.getSensorHysteresis = void 0;
const number_utils_1 = require("./number-utils");
// Banda muerta por sensor para evitar alertas repetidas por ruido alrededor del umbral.
const getSensorHysteresis = (sensorType, ruleValue) => {
    if (sensorType === "HC-SR04")
        return 3;
    if (sensorType === "PH-4502C")
        return 0.2;
    if (sensorType === "TS300B")
        return Math.max(5, Math.abs(ruleValue) * 0.05);
    return 0;
};
exports.getSensorHysteresis = getSensorHysteresis;
// Tolerancia máxima de cercanía para considerar coherente un cruce de regla.
const getSensorProximity = (sensorType, ruleValue) => {
    if (sensorType === "HC-SR04")
        return 5;
    if (sensorType === "PH-4502C")
        return 0.5;
    if (sensorType === "TS300B")
        return Math.max(25, Math.abs(ruleValue) * 0.15);
    return 0;
};
exports.getSensorProximity = getSensorProximity;
// Identifica si la regla ocupa un extremo de la lista ordenada para proteger alertas críticas.
const getOuterExtreme = (index, total) => {
    if (total <= 1)
        return "both";
    if (index === 0)
        return "min";
    if (index === total - 1)
        return "max";
    return undefined;
};
exports.getOuterExtreme = getOuterExtreme;
// Usa las reglas personalizadas o deriva límites desde min_value/max_value por compatibilidad.
const getEffectiveAlertRules = (sensor) => {
    if (sensor.alert_rules && sensor.alert_rules.length > 0)
        return [...sensor.alert_rules].sort((a, b) => a.value - b.value);
    const rules = [];
    if (sensor.min_value !== undefined)
        rules.push({ condition: "lte", value: sensor.min_value });
    if (sensor.max_value !== undefined)
        rules.push({ condition: "gte", value: sensor.max_value });
    return rules.sort((a, b) => a.value - b.value);
};
exports.getEffectiveAlertRules = getEffectiveAlertRules;
// Evalúa la transición de una regla con cercanía coherente, protección de extremos e histéresis.
const evaluateRuleTransition = (value, sensorType, rule, isTriggered, depositName = "", unit = "", prevValue, outerExtreme) => {
    const valRounded = (0, number_utils_1.roundTo1Decimal)(value);
    const prevRounded = prevValue !== undefined ? (0, number_utils_1.roundTo1Decimal)(prevValue) : undefined;
    const ruleVal = (0, number_utils_1.roundTo1Decimal)(rule.value);
    const hysteresis = (0, exports.getSensorHysteresis)(sensorType, ruleVal);
    if (!isTriggered) {
        const proximity = (0, exports.getSensorProximity)(sensorType, ruleVal);
        const crossed = prevRounded !== undefined && ((prevRounded < ruleVal && valRounded >= ruleVal) ||
            (prevRounded > ruleVal && valRounded <= ruleVal));
        const nearCross = crossed && Math.abs(valRounded - ruleVal) <= proximity;
        const lowExtreme = (outerExtreme === "min" || outerExtreme === "both") && valRounded < ruleVal && (prevRounded === undefined || prevRounded > ruleVal);
        const highExtreme = (outerExtreme === "max" || outerExtreme === "both") && valRounded > ruleVal && (prevRounded === undefined || prevRounded < ruleVal);
        const hit = rule.condition === "eq"
            ? (valRounded === ruleVal || nearCross || lowExtreme || highExtreme)
            : (rule.condition === "lte" ? valRounded <= ruleVal : valRounded >= ruleVal);
        if (!hit)
            return { shouldNotify: false, nextTriggered: false, message: "", triggerValue: valRounded };
        const unitStr = unit ? ` ${unit}` : "";
        const formattedRule = (0, number_utils_1.formatCleanNumber)(ruleVal);
        const formattedVal = (0, number_utils_1.formatCleanNumber)(valRounded);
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
exports.evaluateRuleTransition = evaluateRuleTransition;
// Evalúa de forma inclusiva si una lectura alcanza o rebasa el umbral de un sensor.
const evaluateThreshold = (value, minVal, maxVal, depositName = "", unit = "") => {
    const valRounded = (0, number_utils_1.roundTo1Decimal)(value);
    const formattedVal = (0, number_utils_1.formatCleanNumber)(valRounded);
    const unitStr = unit ? ` ${unit}` : "";
    if (minVal !== undefined && valRounded <= minVal) {
        const formattedMin = (0, number_utils_1.formatCleanNumber)(minVal);
        const action = valRounded === minVal ? "alcanzó el mínimo" : "bajó del mínimo";
        return {
            isTriggered: true,
            type: "min",
            message: `${depositName} ${action}: ${formattedVal}/${formattedMin}${unitStr}`,
            triggerValue: valRounded
        };
    }
    if (maxVal !== undefined && valRounded >= maxVal) {
        const formattedMax = (0, number_utils_1.formatCleanNumber)(maxVal);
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
exports.evaluateThreshold = evaluateThreshold;
