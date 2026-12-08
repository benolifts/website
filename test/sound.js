
export {
	setSoundOptions,
	startSound,
	stopSound,
	getSoundData,
	startRecording,
	stopRecording,
	setRecordingSavedCallback
};


let soundStarted = false;

let soundOptions = {
	singlePhase: false,
	sampleRate: 48000,
	bufferDuration: 50,
	volume: 1,
	smoothLength: 5,
	useInterpolation: true,
	debug: false,

	resonance_amount: 10,
	harmonic: 2.5,
	half_harmonic: 0.1,
	double_harmonic: 0.1,

	poles: 1,
	throttle: 0,
	winding_volume_multiplier: 0.1
};


let motorResonance = 0;

let audioCtx = null;

let inverterNode = null;
let gainNode = null;
let recordNode = null;
let motorBodyNode = null;
let bearingNode = null;

let recordingSavedCallback = null;

let soundData = {};


/* =========================================================
 * VALUE NORMALISATION
 * ========================================================= */

function normaliseMotorResonance(value) {

	const f = Number(value);

	if (!Number.isFinite(f) || f <= 0) return 0;

	return Math.min(
		10000,
		soundOptions.sampleRate * 0.45,
		f
	);
}


function normalisePositiveValue(value, fallback) {

	const number = Number(value);

	if (!Number.isFinite(number) || number <= 0) {
		return fallback;
	}

	return number;
}


function normaliseGainValue(value, fallback) {

	const number = Number(value);

	if (!Number.isFinite(number) || number < 0) {
		return fallback;
	}

	return number;
}


function normalisePoleCount(value) {

	const number = Number(value);

	if (!Number.isFinite(number) || number <= 0) {
		return 1;
	}

	return Math.max(1, Math.round(number));
}


function normaliseThrottleMagnitude(value) {

	const number = Number(value);

	if (!Number.isFinite(number)) {
		return 0;
	}

	return Math.min(1, Math.abs(number));
}


/* =========================================================
 * SEND SETTINGS TO ACTIVE WORKLETS
 * ========================================================= */

function updateWorkletControls() {

	inverterNode?.port.postMessage({
		type: "set-harmonics",

		harmonic: soundOptions.harmonic,
		half_harmonic: soundOptions.half_harmonic,
		double_harmonic: soundOptions.double_harmonic
	});


	motorBodyNode?.port.postMessage({
		type: "set-motor-controls",

		resonance_amount: soundOptions.resonance_amount
	});


	motorBodyNode?.port.postMessage({
		type: "set-pwm-gains",

		harmonic: soundOptions.harmonic,
		half_harmonic: soundOptions.half_harmonic,
		double_harmonic: soundOptions.double_harmonic
	});


	/*
	 * Bearing and winding share the same processor.
	 * Send all their controls directly to it.
	 */

	bearingNode?.port.postMessage({
		type: "set-controls",

		throttle: soundOptions.throttle,
		poles: soundOptions.poles,

		winding_volume_multiplier:
		soundOptions.winding_volume_multiplier
	});
}


/* =========================================================
 * LIVE SIMULATOR MOTOR SOUND UPDATES
 * ========================================================= */

function updateLiveMotorSoundControls(data = {}) {

	let changed = false;

	if (data.throttle != null) {

		soundOptions.throttle =
		normaliseThrottleMagnitude(data.throttle);

		changed = true;
	}

	if (data.poles != null) {

		soundOptions.poles =
		normalisePoleCount(data.poles);

		changed = true;
	}

	if (data.winding_volume_multiplier != null) {

		soundOptions.winding_volume_multiplier =
		normaliseGainValue(
			data.winding_volume_multiplier,
			soundOptions.winding_volume_multiplier
		);

		changed = true;
	}

	if (changed) {
		updateWorkletControls();
	}
}


/* =========================================================
 * SET SOUND OPTIONS
 * ========================================================= */

function setSoundOptions(newOptions = {}) {

	for (const key in newOptions) {

		if (key === "resonance") {

			motorResonance = normaliseMotorResonance(
				newOptions[key]
			);

			motorBodyNode?.port.postMessage({
				type: "set-resonance",
				value: motorResonance
			});

		} else if (key === "resonance_amount") {

			soundOptions.resonance_amount =
			normalisePositiveValue(
				newOptions[key],
				10
			);

		} else if (key === "harmonic") {

			soundOptions.harmonic =
			normaliseGainValue(
				newOptions[key],
				2.5
			);

		} else if (key === "half_harmonic") {

			soundOptions.half_harmonic =
			normaliseGainValue(
				newOptions[key],
				0.1
			);

		} else if (key === "double_harmonic") {

			soundOptions.double_harmonic =
			normaliseGainValue(
				newOptions[key],
				0.1
			);

		} else if (key === "poles") {

			soundOptions.poles =
			normalisePoleCount(newOptions[key]);

		} else if (key === "throttle") {

			soundOptions.throttle =
			normaliseThrottleMagnitude(newOptions[key]);

		} else if (key === "winding_volume_multiplier") {

			soundOptions.winding_volume_multiplier =
			normaliseGainValue(
				newOptions[key],
				0.1
			);

		} else {

			soundOptions[key] = newOptions[key];
		}
	}

	updateWorkletControls();

	if (gainNode && audioCtx && audioCtx.state !== "closed") {

		gainNode.gain.linearRampToValueAtTime(
			soundOptions.volume,
			audioCtx.currentTime + 0.5
		);
	}
}


/* =========================================================
 * SOUND DATA
 * ========================================================= */

function getSoundData() {

	let pulsingFrequency = soundData.PWMfreq ?? 0;

	if (soundData.pulsingMethod === "SYNC") {

		pulsingFrequency =
		soundData.pulsePattern * 2 * soundData.sineFreq;
	}

	return {
		pulsingFrequency,
		mode: soundData.pulsePattern ?? "OFF",
		sineFrequency: soundData.sineFreq,
		PWMfreqTime: soundData.PWMfreqTime,

		soundOptions: {
			...soundOptions,
			resonance: motorResonance
		}
	};
}


/* =========================================================
 * RECORDING
 * ========================================================= */

function startRecording() {

	if (!recordNode) {
		throw new Error("Sound has not been started.");
	}

	soundOptions.recording = true;

	recordNode.port.postMessage({
		record: true
	});
}


function stopRecording() {

	if (!recordNode) return;

	soundOptions.recording = false;

	recordNode.port.postMessage({
		record: false,
		saveRecording: true
	});
}


function setRecordingSavedCallback(callback) {

	recordingSavedCallback = callback;
}


/* =========================================================
 * WAV ENCODING
 * ========================================================= */

function audioBufferToWav(sampleRate, channelBuffers) {

	const channels = channelBuffers.length;
	const samples = channelBuffers[0].length;

	const buffer = new ArrayBuffer(
		44 + samples * channels * 2
	);

	const view = new DataView(buffer);

	const writeString = (offset, value) => {

		for (let i = 0; i < value.length; i++) {

			view.setUint8(
				offset + i,
				 value.charCodeAt(i)
			);
		}
	};

	writeString(0, "RIFF");
	view.setUint32(4, 36 + samples * channels * 2, true);
	writeString(8, "WAVE");
	writeString(12, "fmt ");

	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, channels, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * channels * 2, true);
	view.setUint16(32, channels * 2, true);
	view.setUint16(34, 16, true);

	writeString(36, "data");
	view.setUint32(40, samples * channels * 2, true);

	let offset = 44;

	for (let i = 0; i < samples; i++) {

		for (let ch = 0; ch < channels; ch++) {

			const value = Math.max(
				-1,
				Math.min(1, channelBuffers[ch][i])
			);

			view.setInt16(
				offset,
				 value < 0 ? value * 32768 : value * 32767,
				 true
			);

			offset += 2;
		}
	}

	return buffer;
}


/* =========================================================
 * START SOUND
 * ========================================================= */

async function startSound() {

	if (soundStarted) {
		stopSound();
	}

	soundStarted = true;

	const channels = 1;

	const context = new AudioContext({
		sampleRate: soundOptions.sampleRate,
		numberOfOutputs: channels
	});

	audioCtx = context;

	try {

		await context.audioWorklet.addModule("processor.js");


		/*
		 * Inverter generator.
		 */

		inverterNode = new AudioWorkletNode(
			context,
			"vf-generator" +
			(soundOptions.singlePhase ? "-single-phase" : ""),
											{
												numberOfInputs: 0,
												numberOfOutputs: channels,

												processorOptions: {
													...soundOptions
												}
											}
		);


		const smoothNode = new AudioWorkletNode(
			context,
			"vf-filter"
		);


		/*
		 * Motor resonator.
		 */

		motorBodyNode = new AudioWorkletNode(
			context,
			"vf-motor-body",
			{
				numberOfInputs: 1,
				numberOfOutputs: 1,
				outputChannelCount: [channels],
				channelCount: channels,
				channelCountMode: "explicit",

				processorOptions: {
					sampleRate: soundOptions.sampleRate,
					resonance: motorResonance,
					resonance_amount: soundOptions.resonance_amount,
					harmonic: soundOptions.harmonic,
					half_harmonic: soundOptions.half_harmonic,
					double_harmonic: soundOptions.double_harmonic
				}
			}
		);


		/*
		 * Bearing and winding processor.
		 *
		 * The original bearing oscillator is retained.
		 * The winding oscillator is generated alongside it.
		 */

		bearingNode = new AudioWorkletNode(
			context,
			"vf-distort",
			{
				numberOfInputs: 1,
				numberOfOutputs: 1,
				outputChannelCount: [channels],
				channelCount: channels,
				channelCountMode: "explicit",

				processorOptions: {
					sampleRate: soundOptions.sampleRate,

					throttle: soundOptions.throttle,
					poles: soundOptions.poles,

					winding_volume_multiplier:
					soundOptions.winding_volume_multiplier
				}
			}
		);


		gainNode = new GainNode(context);

		recordNode = new AudioWorkletNode(
			context,
			"vf-record"
		);


		/*
		 * Signal chain:
		 *
		 * Generator -> filter -> motor resonator
		 *            -> bearing + winding -> gain
		 *            -> recording/output
		 */

		inverterNode
		.connect(smoothNode)
		.connect(motorBodyNode)
		.connect(bearingNode)
		.connect(gainNode)
		.connect(recordNode)
		.connect(context.destination);


		/*
		 * Send the current sound settings to active worklets.
		 */

		updateWorkletControls();


		/*
		 * Receive generator telemetry.
		 * No frequency handoff is needed for the winding:
		 * it reads the same sineFreq as the bearing directly.
		 */

		inverterNode.port.onmessage = ({ data }) => {

			soundData = data;
		};


		recordNode.port.onmessage = ({ data }) => {

			if (!data?.[0]?.length) return;

			const sampleLength = data[0][0].length;

			let maxLength = 0;

			for (const channel of data) {

				maxLength = Math.max(
					maxLength,
					channel.length * sampleLength
				);
			}

			const channelsData = data.map(channel => {

				const result = new Float32Array(maxLength);
				let position = 0;

				for (const block of channel) {

					result.set(block, position);
					position += sampleLength;
				}

				return result;
			});

			const wav = audioBufferToWav(
				soundOptions.sampleRate,
				channelsData
			);

			const url = URL.createObjectURL(
				new Blob([wav], { type: "audio/wav" })
			);

			if (typeof recordingSavedCallback === "function") {

				recordingSavedCallback(url);

			} else {

				console.error("No recording callback has been set.");
			}
		};


		gainNode.gain.setValueAtTime(
			soundOptions.volume,
			context.currentTime
		);


		/*
		 * Simulator update callback.
		 *
		 * The inverter generator receives the pulse data.
		 * Throttle and winding controls are separately sent
		 * to the bearing/winding processor.
		 */

		return (data, deltaTime) => {

			if (!data) return;

			data.deltaTime = deltaTime;

			updateLiveMotorSoundControls(data);

			inverterNode.port.postMessage(data);
		};

	} catch (error) {

		soundStarted = false;

		inverterNode = null;
		motorBodyNode = null;
		bearingNode = null;
		gainNode = null;
		recordNode = null;

		if (audioCtx === context) {
			audioCtx = null;
		}

		if (context.state !== "closed") {
			await context.close().catch(() => {});
		}

		throw error;
	}
}


/* =========================================================
 * STOP SOUND
 * ========================================================= */

function stopSound() {

	const context = audioCtx;

	audioCtx = null;

	if (context && context.state !== "closed") {
		void context.close();
	}

	soundStarted = false;

	inverterNode = null;
	motorBodyNode = null;
	bearingNode = null;
	gainNode = null;
	recordNode = null;
}
