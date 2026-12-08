import {
	setBulkParameters,
	pulse,
	sineFreq,
	pulsingPower,
	PWMfreq,
	pulsePattern,
	PWMfreqTime,
	pulsingMethod,
	high1,
	low1,
	high2,
	low2,
	high3,
	low3,
	highMask,
	lowMask,
	fullMask,
	setFrequency,
	setPower
} from "./pulsing.js";


let sampleRate = 48000;
let microsecPerSamples;

let idx = 0;
let PWMIndex = 0;
let sineProgress = 0;
let interpolationProgress = 0;

let powerIncrementFactor = 0.1;

let prevFrequency = 0;
let prevPower = 0;
let targetFrequency = 0;
let targetPower = 0;
let deltaTime = 0;

let soundOptions = {};
let buffer = [];

let recordOptions = {
	recording: false
};


/* =========================================================
 * HARMONIC PHASE TRACKING
 * ========================================================= */

let halfHarmonicPhase = 0;
let doubleHarmonicPhase = 0;

let halfHarmonicCarrierPhase = 0;
let doubleHarmonicCarrierPhase = 0;


/* =========================================================
 * MOTOR SOUND CONTROLS
 * ========================================================= */

const MOTOR_INPUT_GAIN = 0.38;

const MOTOR_DC_BLOCK_HZ = 8;

const MOTOR_FREQUENCY_GLIDE_SECONDS = 0.34;

const MOTOR_WINDING_VOLUME_MULTIPLIER = 0.1;

const MOTOR_WINDING_SMOOTHING_SECONDS = 0.025;

// Small parallel dry signal to add body without
// substantially changing the resonant sound.

const MOTOR_RESONANCE_WET_MIX = 0.90;
const MOTOR_RESONANCE_DRY_MIX = 0.10;


/* =========================================================
 * LIMITER CONTROLS
 * ========================================================= */

const MOTOR_LIMIT_CEILING = 0.995;

const MOTOR_LIMIT_LOOKAHEAD_MS = 2;

const MOTOR_LIMIT_RELEASE_MS = 50;


/* =========================================================
 * COUNT SET BITS
 * ========================================================= */

function popCount(x) {

	let n = 0;

	while (x) {
		x &= x - 1;
		n++;
	}

	return n;
}


/* =========================================================
 * CONTROL VALUE VALIDATION
 * ========================================================= */

function validPositiveValue(value, fallback) {

	const number = Number(value);

	if (!Number.isFinite(number) || number <= 0) {
		return fallback;
	}

	return number;
}


function validGainValue(value, fallback) {

	const number = Number(value);

	if (!Number.isFinite(number) || number < 0) {
		return fallback;
	}

	return number;
}


function validPoleCount(value) {

	const number = Number(value);

	if (!Number.isFinite(number) || number <= 0) {
		return 1;
	}

	return Math.max(1, Math.round(number));
}


function validThrottleMagnitude(value) {

	const number = Number(value);

	if (!Number.isFinite(number)) {
		return 0;
	}

	return Math.min(1, Math.abs(number));
}


/* =========================================================
 * HARMONIC PULSE GENERATION
 * ========================================================= */

function harmonicPulse(sineTime, pwmTime, ratio) {

	const isHalf = ratio === 0.5;
	const isDouble = ratio === 2;

	if (!isHalf && !isDouble) {
		return 0;
	}

	let sinePhase = isHalf
	? halfHarmonicPhase
	: doubleHarmonicPhase;

	let carrierPhase = isHalf
	? halfHarmonicCarrierPhase
	: doubleHarmonicCarrierPhase;

	let registers = 0;


	// -----------------------------------------------------
	// ASYNC MODE
	// -----------------------------------------------------

	if (pulsingMethod === "ASYNC") {

		if (PWMfreq >= 1) {

			const angle = sinePhase * Math.PI * 2;

			const Sine1 = Math.sin(angle);

			const Sine2 = Math.sin(
				angle - Math.PI * 2 / 3
			);

			const Sine3 = Math.sin(
				angle - Math.PI * 4 / 3
			);

			const triangleSync = Math.abs(
				(carrierPhase * 2) % 2 - 1
			);

			const pattern1 = Sine1 > 0 ? high1 : low1;
			const pattern2 = Sine2 > 0 ? high2 : low2;
			const pattern3 = Sine3 > 0 ? high3 : low3;

			registers =
			(Math.abs(Sine1 * pulsingPower) > triangleSync
			? pattern1 : 0)
			|
			(Math.abs(Sine2 * pulsingPower) > triangleSync
			? pattern2 : 0)
			|
			(Math.abs(Sine3 * pulsingPower) > triangleSync
			? pattern3 : 0);

			carrierPhase +=
			(PWMfreq * ratio) / sampleRate;

			carrierPhase %= 1;
		}

		sinePhase +=
		(sineFreq * ratio) / sampleRate;

		sinePhase %= 1;

		if (isHalf) {

			halfHarmonicPhase = sinePhase;
			halfHarmonicCarrierPhase = carrierPhase;

		} else {

			doubleHarmonicPhase = sinePhase;
			doubleHarmonicCarrierPhase = carrierPhase;
		}

		return registers;
	}


	// -----------------------------------------------------
	// SYNC AND SHE-PWM MODES
	// -----------------------------------------------------

	if (sineFreq > 0) {

		const harmonicSineTime =
		sinePhase * (1000000 / sineFreq);

		registers = pulse(
			harmonicSineTime,
			pwmTime
		);
	}

	sinePhase +=
	(sineFreq * ratio) / sampleRate;

	sinePhase %= 1;

	if (isHalf) {

		halfHarmonicPhase = sinePhase;

	} else {

		doubleHarmonicPhase = sinePhase;
	}

	return registers;
}


/* =========================================================
 * TELEMETRY
 * ========================================================= */

function shouldSendTelemetry(processor, frameCount) {

	processor.telemetryFrames += frameCount;

	if (processor.telemetryFrames < processor.telemetryInterval) {
		return false;
	}

	processor.telemetryFrames %= processor.telemetryInterval;

	return true;
}


/* =========================================================
 * INVERTER SOURCE LEVEL
 * ========================================================= */

const MOTOR_THREE_PHASE_MAX =
(popCount(highMask) + popCount(lowMask)) *
powerIncrementFactor;

const MOTOR_THREE_PHASE_AC_PEAK =
MOTOR_THREE_PHASE_MAX * 0.5;

const MOTOR_SINGLE_PHASE_AC_PEAK =
3 * powerIncrementFactor;

const MOTOR_SOURCE_AC_PEAK = Math.max(
	MOTOR_THREE_PHASE_AC_PEAK,
	MOTOR_SINGLE_PHASE_AC_PEAK
);


/* =========================================================
 * INVERTER GENERATORS
 * ========================================================= */

class NoiseGenerator3Phase extends AudioWorkletProcessor {

	constructor(options) {

		super();

		soundOptions = options.processorOptions || {};

		sampleRate = soundOptions.sampleRate || 48000;
		microsecPerSamples = 1000000 / sampleRate;

		this.harmonicGain = validGainValue(
			soundOptions.harmonic,
			2.5
		);

		this.halfHarmonicGain = validGainValue(
			soundOptions.half_harmonic,
			0.1
		);

		this.doubleHarmonicGain = validGainValue(
			soundOptions.double_harmonic,
			0.1
		);

		this.telemetryFrames = 0;
		this.telemetryInterval = sampleRate / 30;

		this.port.onmessage = ({ data }) => {

			if (!data) return;

			if (data.type === "set-harmonics") {

				if (data.harmonic != null) {

					this.harmonicGain = validGainValue(
						data.harmonic,
						this.harmonicGain
					);
				}

				if (data.half_harmonic != null) {

					this.halfHarmonicGain = validGainValue(
						data.half_harmonic,
						this.halfHarmonicGain
					);
				}

				if (data.double_harmonic != null) {

					this.doubleHarmonicGain = validGainValue(
						data.double_harmonic,
						this.doubleHarmonicGain
					);
				}

				return;
			}

			const d = data.deltaTime;

			if (!isNaN(d) && d > 0 && soundOptions.useInterpolation) {

				deltaTime = d * 1000;
				prevFrequency = sineFreq;
				prevPower = pulsingPower;
				interpolationProgress = 0;
			}

			setBulkParameters(data);

			targetFrequency = data.frequency;
			targetPower = data.power;
		};
	}


	process(inputs, outputs) {

		const output = outputs[0][0];
		const len = output.length;

		if (soundOptions.useInterpolation && deltaTime > 0) {

			const interp = Math.min(
				1,
				interpolationProgress / deltaTime
			);

			setFrequency(
				prevFrequency + interp * (targetFrequency - prevFrequency)
			);

			setPower(
				prevPower + interp * (targetPower - prevPower)
			);

			interpolationProgress += len * microsecPerSamples;
		}

		if (!(sineFreq > 0)) {

			output.fill(0);
			return true;
		}

		const noOfSamples =
		1000000 / sineFreq / microsecPerSamples;

		idx = Math.floor(noOfSamples * sineProgress);

		if (soundOptions.debug && recordOptions.recording) {

			const combined = new Float32Array(len);
			const phase1 = new Float32Array(len);
			const phase2 = new Float32Array(len);
			const phase3 = new Float32Array(len);

			for (let i = 1; i < 5; i++) {

				if (buffer[i] == null) {
					buffer[i] = [];
				}
			}

			for (let i = 0; i < len; i++) {

				const pwmTime =
				(PWMIndex + i) * microsecPerSamples;

				const sineTime =
				(i + idx) * microsecPerSamples;

				const registers = pulse(
					sineTime,
					pwmTime
				);

				const high = popCount(registers & highMask);
				const low = popCount(registers & lowMask);

				let current = high + low;

				if (high === 0 || low === 0) {
					current = 0;
				}

				const halfRegisters = harmonicPulse(
					sineTime,
					pwmTime,
					0.5
				);

				const halfHigh =
				popCount(halfRegisters & highMask);

				const halfLow =
				popCount(halfRegisters & lowMask);

				let halfCurrent = halfHigh + halfLow;

				if (halfHigh === 0 || halfLow === 0) {
					halfCurrent = 0;
				}

				const doubleRegisters = harmonicPulse(
					sineTime,
					pwmTime,
					2
				);

				const doubleHigh =
				popCount(doubleRegisters & highMask);

				const doubleLow =
				popCount(doubleRegisters & lowMask);

				let doubleCurrent = doubleHigh + doubleLow;

				if (doubleHigh === 0 || doubleLow === 0) {
					doubleCurrent = 0;
				}

				const value = (
					current * this.harmonicGain +
					halfCurrent * this.halfHarmonicGain +
					doubleCurrent * this.doubleHarmonicGain
				) * powerIncrementFactor;

				output[i] = value;
				combined[i] = value;

				phase1[i] =
				registers & high1 ? 0.2 :
				registers & low1 ? -0.2 : 0;

				phase2[i] =
				registers & high2 ? 0.2 :
				registers & low2 ? -0.2 : 0;

				phase3[i] =
				registers & high3 ? 0.2 :
				registers & low3 ? -0.2 : 0;
			}

			buffer[1].push(combined);
			buffer[2].push(phase1);
			buffer[3].push(phase2);
			buffer[4].push(phase3);

		} else {

			for (let i = 0; i < len; i++) {

				const pwmTime =
				(PWMIndex + i) * microsecPerSamples;

				const sineTime =
				(i + idx) * microsecPerSamples;

				const registers = pulse(
					sineTime,
					pwmTime
				);

				const high = popCount(registers & highMask);
				const low = popCount(registers & lowMask);

				let current = high + low;

				if (high === 0 || low === 0) {
					current = 0;
				}

				const halfRegisters = harmonicPulse(
					sineTime,
					pwmTime,
					0.5
				);

				const halfHigh =
				popCount(halfRegisters & highMask);

				const halfLow =
				popCount(halfRegisters & lowMask);

				let halfCurrent = halfHigh + halfLow;

				if (halfHigh === 0 || halfLow === 0) {
					halfCurrent = 0;
				}

				const doubleRegisters = harmonicPulse(
					sineTime,
					pwmTime,
					2
				);

				const doubleHigh =
				popCount(doubleRegisters & highMask);

				const doubleLow =
				popCount(doubleRegisters & lowMask);

				let doubleCurrent = doubleHigh + doubleLow;

				if (doubleHigh === 0 || doubleLow === 0) {
					doubleCurrent = 0;
				}

				output[i] = (
					current * this.harmonicGain +
					halfCurrent * this.halfHarmonicGain +
					doubleCurrent * this.doubleHarmonicGain
				) * powerIncrementFactor;
			}
		}

		PWMIndex = (PWMIndex + len) % 2 ** 32;

		sineProgress =
		(sineProgress + len / noOfSamples) % 1;

		if (shouldSendTelemetry(this, len)) {

			this.port.postMessage({
				PWMfreq,
				microsecPerSamples,
				pulsingMethod,
				PWMfreqTime,
				sineFreq,
				pulsePattern
			});
		}

		if (recordOptions.recording) {

			for (let i = 1; i < outputs.length; i++) {

				if (buffer[i] == null) {
					buffer[i] = [];
				}

				buffer[i].push(outputs[i][0]);
			}
		}

		return true;
	}
}


class NoiseGeneratorSinglePhase extends AudioWorkletProcessor {

	constructor(options) {

		super();

		soundOptions = options.processorOptions || {};

		sampleRate = soundOptions.sampleRate || 48000;
		microsecPerSamples = 1000000 / sampleRate;

		this.harmonicGain = validGainValue(
			soundOptions.harmonic,
			2.5
		);

		this.halfHarmonicGain = validGainValue(
			soundOptions.half_harmonic,
			0.1
		);

		this.doubleHarmonicGain = validGainValue(
			soundOptions.double_harmonic,
			0.1
		);

		this.telemetryFrames = 0;
		this.telemetryInterval = sampleRate / 30;

		this.port.onmessage = ({ data }) => {

			if (!data) return;

			if (data.type === "set-harmonics") {

				if (data.harmonic != null) {

					this.harmonicGain = validGainValue(
						data.harmonic,
						this.harmonicGain
					);
				}

				if (data.half_harmonic != null) {

					this.halfHarmonicGain = validGainValue(
						data.half_harmonic,
						this.halfHarmonicGain
					);
				}

				if (data.double_harmonic != null) {

					this.doubleHarmonicGain = validGainValue(
						data.double_harmonic,
						this.doubleHarmonicGain
					);
				}

				return;
			}

			const d = data.deltaTime;

			if (!isNaN(d) && d > 0 && soundOptions.useInterpolation) {

				deltaTime = d * 1000;
				prevFrequency = sineFreq;
				prevPower = pulsingPower;
				interpolationProgress = 0;
			}

			setBulkParameters(data);

			targetFrequency = data.frequency;
			targetPower = data.power;
		};
	}


	process(inputs, outputs) {

		const output = outputs[0][0];
		const len = output.length;

		if (soundOptions.useInterpolation && deltaTime > 0) {

			const interp = Math.min(
				1,
				interpolationProgress / deltaTime
			);

			setFrequency(
				prevFrequency + interp * (targetFrequency - prevFrequency)
			);

			setPower(
				prevPower + interp * (targetPower - prevPower)
			);

			interpolationProgress += len * microsecPerSamples;
		}

		if (!(sineFreq > 0)) {

			output.fill(0);
			return true;
		}

		const noOfSamples =
		1000000 / sineFreq / microsecPerSamples;

		idx = Math.floor(noOfSamples * sineProgress);

		for (let i = 0; i < len; i++) {

			const pwmTime =
			(PWMIndex + i) * microsecPerSamples;

			const sineTime =
			(i + idx) * microsecPerSamples;

			const registers = pulse(
				sineTime,
				pwmTime
			);

			const current =
			registers & high1 ? 1 :
			registers & low1 ? -1 : 0;

			const halfRegisters = harmonicPulse(
				sineTime,
				pwmTime,
				0.5
			);

			const halfCurrent =
			halfRegisters & high1 ? 1 :
			halfRegisters & low1 ? -1 : 0;

			const doubleRegisters = harmonicPulse(
				sineTime,
				pwmTime,
				2
			);

			const doubleCurrent =
			doubleRegisters & high1 ? 1 :
			doubleRegisters & low1 ? -1 : 0;

			output[i] = (
				current * this.harmonicGain +
				halfCurrent * this.halfHarmonicGain +
				doubleCurrent * this.doubleHarmonicGain
			) * 3 * powerIncrementFactor;
		}

		PWMIndex = (PWMIndex + len) % 2 ** 32;

		sineProgress =
		(sineProgress + len / noOfSamples) % 1;

		if (shouldSendTelemetry(this, len)) {

			this.port.postMessage({
				PWMfreq,
				microsecPerSamples,
				pulsingMethod,
				sineFreq,
				PWMfreqTime,
				pulsePattern
			});
		}

		return true;
	}
}


/* =========================================================
 * INVERTER SMOOTHING
 * ========================================================= */

class NoiseFilter extends AudioWorkletProcessor {

	process(inputs, outputs) {

		const input = inputs[0] && inputs[0][0];
		const output = outputs[0][0];

		if (!input) {

			output.fill(0);
			return true;
		}

		/*
		 * The previous seven-sample moving-average filter
		 * has been bypassed. It was removing useful
		 * frequency content and introducing comb filtering.
		 */

		output.set(input);

		return true;
	}
}


/* =========================================================
 * MOTOR RESONANCE
 * ========================================================= */

function validResonance(value, rate) {

	const f = Number(value);

	if (!Number.isFinite(f) || f <= 0) {
		return 0;
	}

	return Math.min(10000, rate * 0.45, f);
}


function motorCoefficients(frequency, rate, q) {

	const f = Math.max(
		10,
		Math.min(frequency, rate * 0.45)
	);

	const g = Math.tan(
		Math.PI * f / rate
	);

	const k = 1 / q;

	const a1 = 1 / (1 + g * (g + k));
	const a2 = g * a1;
	const a3 = g * a2;

	return {
		a1,
		a2,
		a3
	};
}


/* =========================================================
 * MOTOR BODY PROCESSOR
 * ========================================================= */

class MotorBody extends AudioWorkletProcessor {

	constructor(options) {

		super();

		const opts = options.processorOptions || {};

		this.rate = opts.sampleRate || 48000;

		this.frequency = validResonance(
			opts.resonance,
			this.rate
		);

		this.targetFrequency = this.frequency;

		this.q = validPositiveValue(
			opts.resonance_amount,
			10
		);

		this.pwmMuted =
		validGainValue(opts.harmonic, 2.5) === 0 &&
		validGainValue(opts.half_harmonic, 0.1) === 0 &&
		validGainValue(opts.double_harmonic, 0.1) === 0;

		this.ic1eq = 0;
		this.ic2eq = 0;

		this.coefficients = this.frequency > 0
		? motorCoefficients(this.frequency, this.rate, this.q)
		: null;

		this.dcInputPrevious = 0;
		this.dcOutputPrevious = 0;

		this.dcCoefficient = Math.exp(
			-2 * Math.PI * MOTOR_DC_BLOCK_HZ / this.rate
		);

		this.inputGain = MOTOR_INPUT_GAIN;

		this.lookaheadSamples = Math.max(
			1,
			Math.round(
				this.rate * MOTOR_LIMIT_LOOKAHEAD_MS / 1000
			)
		);

		this.limiterBuffer = new Float32Array(
			this.lookaheadSamples + 1
		);

		this.limiterIndex = 0;
		this.limiterGain = 1;

		/*
		 * Per-sample frequency smoothing.
		 *
		 * This was previously calculated but not used.
		 * It is now used to avoid abrupt coefficient
		 * changes at audio block boundaries.
		 */

		this.frequencySmoothing = 1 - Math.exp(
			-1 / (
				this.rate * MOTOR_FREQUENCY_GLIDE_SECONDS
			)
		);

		this.limiterReleaseCoefficient = 1 - Math.exp(
			-1 / (
				this.rate *
				MOTOR_LIMIT_RELEASE_MS / 1000
			)
		);

		this.port.onmessage = ({ data }) => {

			if (!data) return;

			if (data.type === "set-resonance") {

				const next = validResonance(
					data.value,
					this.rate
				);

				this.targetFrequency = next;

				if (next === 0) {

					this.frequency = 0;
					this.coefficients = null;

					this.reset();

				} else if (this.frequency === 0) {

					this.frequency = next;

					this.coefficients = motorCoefficients(
						this.frequency,
						this.rate,
						this.q
					);

					this.reset();
				}

				return;
			}

			if (data.type === "set-motor-controls") {

				if (data.resonance_amount != null) {

					this.q = validPositiveValue(
						data.resonance_amount,
						this.q
					);
				}

				return;
			}

			if (data.type === "set-pwm-gains") {

				this.pwmMuted =
				validGainValue(data.harmonic, 2.5) === 0 &&
				validGainValue(data.half_harmonic, 0.1) === 0 &&
				validGainValue(data.double_harmonic, 0.1) === 0;
			}
		};
	}


	reset() {

		this.ic1eq = 0;
		this.ic2eq = 0;

		this.dcInputPrevious = 0;
		this.dcOutputPrevious = 0;

		this.limiterBuffer.fill(0);
		this.limiterIndex = 0;
		this.limiterGain = 1;
	}


	limitSample(value) {

		const buffer = this.limiterBuffer;
		const length = buffer.length;

		buffer[this.limiterIndex] = value;

		let peak = 0;

		for (let i = 0; i < length; i++) {

			const magnitude = Math.abs(buffer[i]);

			if (magnitude > peak) {
				peak = magnitude;
			}
		}

		const requiredGain = peak > MOTOR_LIMIT_CEILING
		? MOTOR_LIMIT_CEILING / peak
		: 1;

		if (requiredGain < this.limiterGain) {

			this.limiterGain = requiredGain;

		} else {

			this.limiterGain +=
			(1 - this.limiterGain) *
			this.limiterReleaseCoefficient;

			this.limiterGain = Math.min(
				this.limiterGain,
				requiredGain
			);
		}

		const readIndex =
		(this.limiterIndex + 1) % length;

		const delayedSample =
		buffer[readIndex];

		this.limiterIndex = readIndex;

		return delayedSample * this.limiterGain;
	}


	process(inputs, outputs) {

		const input = inputs[0] && inputs[0][0];
		const output = outputs[0][0];

		if (!input) {

			output.fill(0);
			return true;
		}

		if (this.pwmMuted) {

			output.fill(0);
			return true;
		}

		if (this.targetFrequency === 0) {

			output.set(input);
			return true;
		}


		for (let i = 0; i < output.length; i++) {

			// --------------------------------------------
			// DC BLOCKING
			// --------------------------------------------

			const raw = input[i];

			const acInput =
			raw -
			this.dcInputPrevious +
			this.dcCoefficient * this.dcOutputPrevious;

			this.dcInputPrevious = raw;
			this.dcOutputPrevious = acInput;


			// --------------------------------------------
			// INPUT GAIN
			// --------------------------------------------

			const x = acInput * this.inputGain;


			// --------------------------------------------
			// PER-SAMPLE RESONANCE FREQUENCY GLIDE
			// --------------------------------------------

			this.frequency +=
			(this.targetFrequency - this.frequency) *
			this.frequencySmoothing;


			// --------------------------------------------
			// UPDATE RESONANCE COEFFICIENTS
			// --------------------------------------------

			this.coefficients = motorCoefficients(
				this.frequency,
				this.rate,
				this.q
			);

			const c = this.coefficients;


			// --------------------------------------------
			// RESONANCE FILTER
			//
			// Original filter equations and Q are retained.
			// --------------------------------------------

			const v3 = x - this.ic2eq;

			const v1 =
			c.a1 * this.ic1eq +
			c.a2 * v3;

			const v2 =
			this.ic2eq +
			c.a2 * this.ic1eq +
			c.a3 * v3;

			this.ic1eq = 2 * v1 - this.ic1eq;
			this.ic2eq = 2 * v2 - this.ic2eq;


			// --------------------------------------------
			// PARALLEL DRY/WET MIX
			//
			// 90% resonated signal.
			// 10% original motor signal.
			// --------------------------------------------

			const mixedSignal =
			(v2 * MOTOR_RESONANCE_WET_MIX) +
			(x * MOTOR_RESONANCE_DRY_MIX);


			// --------------------------------------------
			// OUTPUT LIMITING
			// --------------------------------------------

			output[i] = this.limitSample(mixedSignal);
		}

		return true;
	}
}


/* =========================================================
 * BEARING AND MOTOR WINDING SOUNDS
 * ========================================================= */

let sineStage = 0;
let windingStage = 0;


// ---------------------------------------------------------
// BEARING SETTINGS
// ---------------------------------------------------------

const BEARING_START_HZ = 110;
const BEARING_FULL_HZ = 180;

const BEARING_GAIN = 0.6;
const BEARING_MAX_VOLUME = 0.3;


// ---------------------------------------------------------
// WINDING SETTINGS
// ---------------------------------------------------------

const WINDING_START_HZ = 10;
const WINDING_FULL_HZ = 35;

const WINDING_FREQUENCY_MULTIPLIER = 8;


// ---------------------------------------------------------
// VOLUME CURVES
// ---------------------------------------------------------

const BEARING_ENTRY_CURVE = 1.15;
const WINDING_ENTRY_CURVE = BEARING_ENTRY_CURVE;


class Distort extends AudioWorkletProcessor {

	constructor(options) {

		super();

		const opts = options.processorOptions || {};

		this.level = 0;
		this.windingLevel = 0;

		this.throttle = validThrottleMagnitude(
			opts.throttle
		);

		this.windingVolumeMultiplier = validGainValue(
			opts.winding_volume_multiplier,
			MOTOR_WINDING_VOLUME_MULTIPLIER
		);

		this.port.onmessage = ({ data }) => {

			if (!data || data.type !== "set-controls") {
				return;
			}

			if (data.throttle != null) {

				this.throttle = validThrottleMagnitude(
					data.throttle
				);
			}

			if (data.winding_volume_multiplier != null) {

				this.windingVolumeMultiplier = validGainValue(
					data.winding_volume_multiplier,
					this.windingVolumeMultiplier
				);
			}
		};
	}


	process(inputs, outputs) {

		const input = inputs[0] && inputs[0][0];
		const output = outputs[0][0];

		if (!input) {

			output.fill(0);
			return true;
		}


		// ------------------------------------------------
		// BEARING VOLUME ENVELOPE
		// ------------------------------------------------

		const bearingLinearTarget = Math.max(
			0,
			Math.min(
				1,
			(sineFreq - BEARING_START_HZ) /
			(BEARING_FULL_HZ - BEARING_START_HZ)
			)
		);

		const bearingTarget = Math.pow(
			bearingLinearTarget,
			BEARING_ENTRY_CURVE
		);


		// ------------------------------------------------
		// WINDING VOLUME ENVELOPE
		// ------------------------------------------------

		const windingLinearTarget = Math.max(
			0,
			Math.min(
				1,
			(sineFreq - WINDING_START_HZ) /
			(WINDING_FULL_HZ - WINDING_START_HZ)
			)
		);

		const windingTarget = Math.pow(
			windingLinearTarget,
			WINDING_ENTRY_CURVE
		);


		// ------------------------------------------------
		// SMOOTH BOTH VOLUME ENVELOPES
		// ------------------------------------------------

		const smoothing = 1 - Math.exp(
			-output.length / (sampleRate * 0.025)
		);

		this.level +=
		(bearingTarget - this.level) * smoothing;

		this.windingLevel +=
		(windingTarget - this.windingLevel) * smoothing;


		// ------------------------------------------------
		// BEARING AMPLITUDE
		// ------------------------------------------------

		const bearingAmplitude = Math.min(
			BEARING_MAX_VOLUME,
			BEARING_GAIN * this.level
		);


		// ------------------------------------------------
		// WINDING AMPLITUDE
		// ------------------------------------------------

		const windingAmplitude =
		this.throttle *
		this.windingVolumeMultiplier *
		this.windingLevel;


		// ------------------------------------------------
		// OSCILLATOR FREQUENCIES
		// ------------------------------------------------

		const bearingPhaseIncrement =
		sineFreq / (2 * sampleRate);

		const windingPhaseIncrement =
		bearingPhaseIncrement *
		WINDING_FREQUENCY_MULTIPLIER;


		// ------------------------------------------------
		// GENERATE BOTH SOUNDS
		// ------------------------------------------------

		for (let i = 0; i < output.length; i++) {

			const bearingSample =
			Math.sin(sineStage * Math.PI * 2) *
			bearingAmplitude;

			const windingSample =
			Math.sin(windingStage * Math.PI * 2) *
			windingAmplitude;

			output[i] =
			input[i] +
			bearingSample +
			windingSample;


			// Bearing oscillator

			sineStage += bearingPhaseIncrement;
			sineStage %= 1;


			// Winding oscillator

			windingStage += windingPhaseIncrement;
			windingStage %= 1;
		}

		return true;
	}
}


/* =========================================================
 * RECORDING
 * ========================================================= */

class Record extends AudioWorkletProcessor {

	constructor() {

		super();

		this.port.onmessage = ({ data }) => {

			recordOptions.recording = data.record ?? false;

			if (buffer[0] == null) {
				buffer[0] = [];
			}

			if (data.saveRecording) {

				this.port.postMessage(buffer);
				buffer = [];
			}
		};
	}


	process(inputs, outputs) {

		const input = inputs[0] && inputs[0][0];
		const output = outputs[0][0];

		if (!input) {

			output.fill(0);
			return true;
		}

		output.set(input);

		if (recordOptions.recording) {
			buffer[0].push(new Float32Array(input));
		}

		return true;
	}
}


/* =========================================================
 * REGISTER PROCESSORS
 * ========================================================= */

registerProcessor("vf-generator", NoiseGenerator3Phase);
registerProcessor("vf-generator-single-phase", NoiseGeneratorSinglePhase);
registerProcessor("vf-filter", NoiseFilter);
registerProcessor("vf-motor-body", MotorBody);
registerProcessor("vf-distort", Distort);
registerProcessor("vf-record", Record);
