/* eslint-disable no-redeclare */
"use strict";
var utils = require("../utils");
var log = require("npmlog");
var mqtt = require('mqtt');
var crypto = require("crypto");
var websocket = require('websocket-stream');
var HttpsProxyAgent = require('https-proxy-agent');
const EventEmitter = require('events');

var identity = function () { };
var form = {};
var getSeqID = function () { };

var topics = ["/legacy_web",
	"/webrtc",
	"/rtc_multi",
	"/onevc",
	"/br_sr",
	"/sr_res",
	"/t_ms",
	"/thread_typing",
	"/orca_typing_notifications",
	"/notify_disconnect",
	"/orca_presence",
	"/inbox",
	"/mercury",
	"/messaging_events",
	"/orca_message_notifications",
	"/pp",
	"/webrtc_response",
	"/ls_resp"
];

/* [ Noti ? ]
!   "/br_sr", //Notification
	* => Need to publish /br_sr right after this
   
!   "/notify_disconnect",
	* => Need to publish /messenger_sync_create_queue right after this

!   "/orca_presence",
	* => Will receive /sr_res right here.
  */

function listenMqtt(defaultFuncs, api, ctx, globalCallback) {
	ctx._stopListening = false;
	ctx._mqttReconnectPending = false;
	ctx._socketReady = false;

	function maybeEmitFullyReady() {
		if (ctx._fullyReadyEmitted) return;
		if (!ctx._socketReady) return;
		ctx._fullyReadyEmitted = true;
		globalCallback(null, { type: "fullyReady" });
	}

	function scheduleReconnect() {
		if (ctx._stopListening || !ctx.globalOptions.autoReconnect || ctx._mqttReconnectPending) return;
		ctx._mqttReconnectPending = true;
		// Exponential backoff with jitter: 1s, 2s, 4s ... capped at 60s.
		// A fixed 1s retry loop is trivially distinguishable from a browser.
		var delay = ctx._mqttReconnectDelay || 1000;
		var jitteredDelay = Math.floor(delay * (0.5 + Math.random()));
		ctx._mqttReconnectDelay = Math.min(delay * 2, 60000);
		setTimeout(function () {
			ctx._mqttReconnectPending = false;
			getSeqID();
		}, jitteredDelay);
	}

	function cleanupMqttClient() {
		if (!ctx.mqttClient) return;
		try {
			ctx.mqttClient.unsubscribe("/webrtc");
			ctx.mqttClient.unsubscribe("/rtc_multi");
			ctx.mqttClient.unsubscribe("/onevc");
			ctx.mqttClient.publish("/browser_close", "{}");
		} catch (_) { }
		try {
			ctx.mqttClient.end(false);
		} catch (_) { }
	}

	//Don't really know what this does but I think it's for the active state?
	//TODO: Move to ctx when implemented
	var chatOn = ctx.globalOptions.online;
	var foreground = true;

	var sessionID = Math.floor(Math.random() * 9007199254740991) + 1;
	var clientID = utils.getGUID();
	var username = {u: ctx.userID,s: sessionID,chat_on: chatOn,fg: foreground,d: clientID,ct: "websocket",aid: "219994525426954", mqtt_sid: "",cp: 3,ecp: 10,st: [],pm: [],dc: "",no_auto_fg: true,gas: null,pack: []};
	var cookies = ctx.jar.getCookies('https://www.facebook.com').join("; ");

	var host;
	if (ctx.mqttEndpoint) host = `${ctx.mqttEndpoint}&sid=${sessionID}&cid=${clientID}`;
	else if (ctx.region) host = `wss://edge-chat.facebook.com/chat?region=${ctx.region.toLocaleLowerCase()}&sid=${sessionID}&cid=${clientID}`;
	else host = `wss://edge-chat.facebook.com/chat?sid=${sessionID}&cid=${clientID}`;
   
	// One stable MQTT client id per login, reused across reconnects. A fresh
	// random id on every connect looks like a brand-new device each time.
	if (!ctx.mqttClientId) {
		ctx.mqttClientId = crypto.randomUUID();
	}

	var options = {
		clientId: ctx.mqttClientId,
		// edge-chat only accepts the legacy MQTT 3.1 dialect: a 3.1.1
		// ("MQTT", v4) CONNECT is dropped by the server without a CONNACK.
		protocolId: 'MQIsdp',
		protocolVersion: 3,
		username: JSON.stringify(username),
		clean: true,
		wsOptions: {
			headers: {
				'Cookie': cookies,
				'Origin': 'https://www.facebook.com',
				'User-Agent': (ctx.globalOptions.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.8103.38 Safari/537.36'),
				'Referer': 'https://www.facebook.com/',
				'Host': new URL(host).hostname //'edge-chat.facebook.com'
			},
			origin: 'https://www.facebook.com',
			protocolVersion: 13
		},
		keepalive: 10,
		reschedulePings: true,
		connectTimeout: 10000,
		reconnectPeriod: 0
	};

	if (typeof ctx.globalOptions.proxy != "undefined") {
		var agent = new HttpsProxyAgent(ctx.globalOptions.proxy);
		options.wsOptions.agent = agent;
	}
  
	ctx.mqttClient = new mqtt.Client(_ => websocket(host, options.wsOptions), options);

	var mqttClient = ctx.mqttClient;
	mqttClient.on('error', function (err) {
		ctx._socketReady = false;
		log.error("listenMqtt", err);
		cleanupMqttClient();
		if (ctx.globalOptions.autoReconnect) scheduleReconnect();
		else {
			globalCallback({
				type: "stop_listen",
				error: "Connection refused: Server unavailable"
			}, null);
		}
	});

	mqttClient.on('connect', function () {
		ctx._mqttReconnectDelay = 1000;
		topics.forEach(topicsub => mqttClient.subscribe(topicsub, { qos: 1 }));

		var topic;
		var queue = {
			sync_api_version: 11,
			max_deltas_able_to_process: 100,
			delta_batch_size: 500,
			encoding: "JSON",
			entity_fbid: ctx.userID,
		};

		if (ctx.syncToken) {
			topic = "/messenger_sync_get_diffs";
			queue.last_seq_id = ctx.lastSeqId;
			queue.sync_token = ctx.syncToken;
		} else {
			topic = "/messenger_sync_create_queue";
			queue.initial_titan_sequence_id = ctx.lastSeqId;
			queue.device_params = null;
		}
		mqttClient.publish(topic, JSON.stringify(queue), { qos: 1, retain: false });

	// set status online
	// fix by NTKhang
	mqttClient.publish("/foreground_state", JSON.stringify({"foreground": chatOn}), {qos: 1});

		var rTimeout = setTimeout(function () {
			cleanupMqttClient();
			scheduleReconnect();
		}, 3000);

		ctx.tmsWait = function () {
			clearTimeout(rTimeout);
			ctx._socketReady = true;
			if (ctx.globalOptions.emitReady) {
				globalCallback(null, { type: "ready", error: null });
			}
			maybeEmitFullyReady();

			delete ctx.tmsWait;
		};
	});

	mqttClient.on('message', function (topic, message, _packet) {
			var jsonMessage;
			try {
				jsonMessage = JSON.parse(message.toString());
			} catch (err) {
				// Facebook answers a stale sync cursor with a plain-text
				// control string instead of a JSON delta batch. The sync
				// stream is dead after that: reconnect so a fresh seq id
				// and sync token are negotiated instead of waiting forever
				// for deltas that never come.
				if (message.toString() === "IRIS_CURSOR_LIMIT") {
					log.warn("listenMqtt", "Sync cursor limit hit; reconnecting for a fresh sync");
					cleanupMqttClient();
					scheduleReconnect();
					return;
				}
				log.error("listenMqtt", err);
				return;
			}
		if (topic === "/t_ms") {
			if (ctx.tmsWait && typeof ctx.tmsWait == "function") ctx.tmsWait();

			if (jsonMessage.firstDeltaSeqId && jsonMessage.syncToken) {
				ctx.lastSeqId = jsonMessage.firstDeltaSeqId;
				ctx.syncToken = jsonMessage.syncToken;
			}

			if (jsonMessage.lastIssuedSeqId) ctx.lastSeqId = parseInt(jsonMessage.lastIssuedSeqId);
			//If it contains more than 1 delta
			for (var i in jsonMessage.deltas) {
				var delta = jsonMessage.deltas[i];
				parseDelta(defaultFuncs, api, ctx, globalCallback, { "delta": delta });
			}
		} else if (topic === "/thread_typing" || topic === "/orca_typing_notifications") {
			var typ = {
				type: "typ",
				isTyping: !!jsonMessage.state,
				from: jsonMessage.sender_fbid.toString(),
				threadID: utils.formatID((jsonMessage.thread || jsonMessage.sender_fbid).toString())
			};
			(function () { globalCallback(null, typ); })();
		} else if (topic === "/orca_presence") {
			if (!ctx.globalOptions.updatePresence) {
				for (var i in jsonMessage.list) {
					var data = jsonMessage.list[i];
					var userID = data["u"];

					var presence = {
						type: "presence",
						userID: userID.toString(),
						//Convert to ms
						timestamp: data["l"] * 1000,
						statuses: data["p"]
					};
					(function () { globalCallback(null, presence); })();
				}
			}
		}

	});

	mqttClient.on('close', function () {
		ctx._socketReady = false;
		if (ctx._stopListening) return;
		scheduleReconnect();
	});

	mqttClient.on('disconnect',function () {
		ctx._socketReady = false;
		if (ctx._stopListening) return;
		scheduleReconnect();
	});
}

function parseArrayJSON(value) {
	if (Array.isArray(value)) return value;
	if (typeof value !== "string") return [];
	try {
		var parsed = JSON.parse(value);
		return Array.isArray(parsed) ? parsed : [];
	} catch (_err) {
		return [];
	}
}

function splitCsv(value) {
	if (Array.isArray(value)) return value;
	if (typeof value !== "string") return [];
	return value
		.split(",")
		.map(function (v) { return v.trim(); })
		.filter(function (v) { return v !== ""; });
}

function addMentionsFromTriples(target, ids, offsets, lengths, body) {
	var max = Math.min(ids.length, offsets.length, lengths.length);
	for (var i = 0; i < max; i++) {
		var id = String(ids[i] || "").trim();
		if (!id) continue;

		var offset = parseInt(offsets[i], 10);
		var length = parseInt(lengths[i], 10);
		if (isNaN(offset) || isNaN(length) || length <= 0) continue;

		target[id] = body.substring(offset, offset + length);
	}
}

function readFbTypedValue(node) {
	if (!node || typeof node !== "object") return undefined;
	if (node.asString != null) return node.asString;
	if (node.asLong != null) return node.asLong;
	if (node.asInt != null) return node.asInt;
	return undefined;
}

function getGbMentionMapFromMetadata(metadata) {
	if (!metadata || typeof metadata !== "object") return null;
	var d = metadata.data || {};
	var nested = d.data || {};
	var gb = nested.Gb || d.Gb;
	var map = gb && gb.asMap && gb.asMap.data;
	return map && typeof map === "object" ? map : null;
}

function extractMentions(message) {
	var body = (message && message.body) || "";
	var mentions = {};

	var mdata = parseArrayJSON(message && message.data && message.data.prng);
	addMentionsFromTriples(
		mentions,
		mdata.map(function (u) { return u && u.i; }),
		mdata.map(function (u) { return u && u.o; }),
		mdata.map(function (u) { return u && u.l; }),
		body
	);

	if (Object.keys(mentions).length === 0) {
		var d = (message && message.data) || {};
		addMentionsFromTriples(
			mentions,
			splitCsv(d.mention_ids || d.mentions_ids || d.mentionIds || (message && (message.mention_ids || message.mentions_ids || message.mentionIds))),
			splitCsv(d.mention_offsets || d.mentions_offsets || d.mentionOffsets || (message && (message.mention_offsets || message.mentions_offsets || message.mentionOffsets))),
			splitCsv(d.mention_lengths || d.mentions_lengths || d.mentionLengths || (message && (message.mention_lengths || message.mentions_lengths || message.mentionLengths))),
			body
		);
	}

	if (Object.keys(mentions).length === 0) {
		var d2 = (message && message.data) || {};
		var ranges = [];
		if (Array.isArray(message && message.ranges)) ranges = message.ranges;
		else if (Array.isArray(d2.ranges)) ranges = d2.ranges;
		else if (Array.isArray(message && message.profileRanges)) ranges = message.profileRanges;
		else if (Array.isArray(d2.profileRanges)) ranges = d2.profileRanges;
		else if (Array.isArray(d2.profile_ranges)) ranges = d2.profile_ranges;
		else if (typeof d2.ranges === "string") ranges = parseArrayJSON(d2.ranges);

		ranges.forEach(function (r) {
			var id =
				(r && r.entity && r.entity.id) ||
				(r && r.entity_fbid) ||
				(r && r.id) ||
				(r && r.i);
			var offset = (r && (r.offset != null ? r.offset : r.o));
			var length = (r && (r.length != null ? r.length : r.l));
			addMentionsFromTriples(mentions, [id], [offset], [length], body);
		});
	}

	if (Object.keys(mentions).length === 0) {
		var gbMap = getGbMentionMapFromMetadata(message && message.messageMetadata);
		if (gbMap) {
			var ids = [];
			var offsets = [];
			var lengths = [];

			Object.keys(gbMap).forEach(function (k) {
				var row = gbMap[k] && gbMap[k].asMap && gbMap[k].asMap.data;
				if (!row) return;
				ids.push(readFbTypedValue(row.id));
				offsets.push(readFbTypedValue(row.offset));
				lengths.push(readFbTypedValue(row.length));
			});

			addMentionsFromTriples(mentions, ids, offsets, lengths, body);
		}
	}

	return mentions;
}

function parseDelta(defaultFuncs, api, ctx, globalCallback, v) {
	if (v.delta.class == "NewMessage") {
		//Not tested for pages
		if (ctx.globalOptions.pageID && ctx.globalOptions.pageID != v.queue) return;

		(function resolveAttachmentUrl(i) {
			if (v.delta.attachments && (i == v.delta.attachments.length)) {
				var fmtMsg;
				try {
					fmtMsg = utils.formatDeltaMessage(v);
				} catch (err) {
					return globalCallback({
						error: "Problem parsing message object. Please open an issue at https://github.com/VangBanLaNhat/fca-unofficial/issues.",
						detail: err,
						res: v,
						type: "parse_error"
					});
				}
				
				if (fmtMsg)
					if (ctx.globalOptions.autoMarkDelivery) markDelivery(ctx, api, fmtMsg.threadID, fmtMsg.messageID);

				return !ctx.globalOptions.selfListen && fmtMsg.senderID === ctx.userID ? undefined : (function () { globalCallback(null, fmtMsg); })();
			} else {
				if (v.delta.attachments && (v.delta.attachments[i].mercury.attach_type == "photo")) {
					api.resolvePhotoUrl(v.delta.attachments[i].fbid, (err, url) => {
						if (!err) v.delta.attachments[i].mercury.metadata.url = url;
						return resolveAttachmentUrl(i + 1);
					});
				} else return resolveAttachmentUrl(i + 1);
			}
		})(0);
	}

	if (v.delta.class == "ClientPayload") {
		var clientPayload = utils.decodeClientPayload(v.delta.payload);
		if (clientPayload && clientPayload.deltas) {
			for (var i in clientPayload.deltas) {
				var delta = clientPayload.deltas[i];
				if (delta.deltaMessageReaction && !!ctx.globalOptions.listenEvents) {
					(function () {
						globalCallback(null, {
							type: "message_reaction",
							threadID: (delta.deltaMessageReaction.threadKey.threadFbId ? delta.deltaMessageReaction.threadKey.threadFbId : delta.deltaMessageReaction.threadKey.otherUserFbId).toString(),
							messageID: delta.deltaMessageReaction.messageId,
							reaction: delta.deltaMessageReaction.reaction,
							senderID: delta.deltaMessageReaction.senderId.toString(),
							userID: delta.deltaMessageReaction.userId.toString()
						});
					})();
				} else if (delta.deltaRecallMessageData && !!ctx.globalOptions.listenEvents) {
					(function () {
						globalCallback(null, {
							type: "message_unsend",
							threadID: (delta.deltaRecallMessageData.threadKey.threadFbId ? delta.deltaRecallMessageData.threadKey.threadFbId : delta.deltaRecallMessageData.threadKey.otherUserFbId).toString(),
							messageID: delta.deltaRecallMessageData.messageID,
							senderID: delta.deltaRecallMessageData.senderID.toString(),
							deletionTimestamp: delta.deltaRecallMessageData.deletionTimestamp,
							timestamp: delta.deltaRecallMessageData.timestamp
						});
					})();
				} else if (delta.deltaMessageReply) {
					var mentions = extractMentions(delta.deltaMessageReply.message);
					var callbackToReturn = {
						type: "message_reply",
						threadID: (delta.deltaMessageReply.message.messageMetadata.threadKey.threadFbId ? delta.deltaMessageReply.message.messageMetadata.threadKey.threadFbId : delta.deltaMessageReply.message.messageMetadata.threadKey.otherUserFbId).toString(),
						messageID: delta.deltaMessageReply.message.messageMetadata.messageId,
						senderID: delta.deltaMessageReply.message.messageMetadata.actorFbId.toString(),
						attachments: delta.deltaMessageReply.message.attachments.map(function (att) {
							var mercury = JSON.parse(att.mercuryJSON);
							Object.assign(att, mercury);
							return att;
						}).map(att => {
							var x;
							try {
								x = utils._formatAttachment(att);
							} catch (ex) {
								x = att;
								x.error = ex;
								x.type = "unknown";
							}
							return x;
						}),
						args: (delta.deltaMessageReply.message.body || "").trim().split(/\s+/),
						body: (delta.deltaMessageReply.message.body || ""),
						isGroup: !!delta.deltaMessageReply.message.messageMetadata.threadKey.threadFbId,
						mentions: mentions,
						timestamp: delta.deltaMessageReply.message.messageMetadata.timestamp,
						participantIDs: (delta.deltaMessageReply.message.participants || []).map(e => e.toString())
					};

					if (delta.deltaMessageReply.repliedToMessage) {
						var rmentions = extractMentions(delta.deltaMessageReply.repliedToMessage);
						callbackToReturn.messageReply = {
							threadID: (delta.deltaMessageReply.repliedToMessage.messageMetadata.threadKey.threadFbId ? delta.deltaMessageReply.repliedToMessage.messageMetadata.threadKey.threadFbId : delta.deltaMessageReply.repliedToMessage.messageMetadata.threadKey.otherUserFbId).toString(),
							messageID: delta.deltaMessageReply.repliedToMessage.messageMetadata.messageId,
							senderID: delta.deltaMessageReply.repliedToMessage.messageMetadata.actorFbId.toString(),
							attachments: delta.deltaMessageReply.repliedToMessage.attachments.map(function (att) {
								var mercury = JSON.parse(att.mercuryJSON);
								Object.assign(att, mercury);
								return att;
							}).map(att => {
								var x;
								try {
									x = utils._formatAttachment(att);
								} catch (ex) {
									x = att;
									x.error = ex;
									x.type = "unknown";
								}
								return x;
							}),
							args: (delta.deltaMessageReply.repliedToMessage.body || "").trim().split(/\s+/),
							body: delta.deltaMessageReply.repliedToMessage.body || "",
							isGroup: !!delta.deltaMessageReply.repliedToMessage.messageMetadata.threadKey.threadFbId,
							mentions: rmentions,
							timestamp: delta.deltaMessageReply.repliedToMessage.messageMetadata.timestamp,
							participantIDs: (delta.deltaMessageReply.repliedToMessage.participants || []).map(e => e.toString())
						};
					} else if (delta.deltaMessageReply.replyToMessageId) {
						return defaultFuncs
							.post("https://www.facebook.com/api/graphqlbatch/", ctx.jar, {
								"av": ctx.globalOptions.pageID,
								"queries": JSON.stringify({
									"o0": {
										//Using the same doc_id as forcedFetch
										"doc_id": "2848441488556444",
										"query_params": {
											"thread_and_message_id": {
												"thread_id": callbackToReturn.threadID,
												"message_id": delta.deltaMessageReply.replyToMessageId.id,
											}
										}
									}
								})
							})
							.then(utils.parseAndCheckLogin(ctx, defaultFuncs))
							.then((resData) => {
								if (resData[resData.length - 1].error_results > 0) throw resData[0].o0.errors;
								if (resData[resData.length - 1].successful_results === 0) throw { error: "forcedFetch: there was no successful_results", res: resData };
								var fetchData = resData[0].o0.data.message;
								var mobj = {};
								for (var n in fetchData.message.ranges) mobj[fetchData.message.ranges[n].entity.id] = (fetchData.message.text || "").substr(fetchData.message.ranges[n].offset, fetchData.message.ranges[n].length);

								callbackToReturn.messageReply = {
									type: "Message",
									threadID: callbackToReturn.threadID,
									messageID: fetchData.message_id,
									senderID: fetchData.message_sender.id.toString(),
									attachments: fetchData.message.blob_attachment.map(att => {
										var x;
										try {
											x = utils._formatAttachment({ blob_attachment: att });
										} catch (ex) {
											x = att;
											x.error = ex;
											x.type = "unknown";
										}
										return x;
									}),
									args: (fetchData.message.text || "").trim().split(/\s+/) || [],
									body: fetchData.message.text || "",
									isGroup: callbackToReturn.isGroup,
									mentions: mobj,
									timestamp: parseInt(fetchData.timestamp_precise)
								};
							})
							.catch(err => log.error("forcedFetch", err))
							.finally(function () {
								if (ctx.globalOptions.autoMarkDelivery) markDelivery(ctx, api, callbackToReturn.threadID, callbackToReturn.messageID);
								!ctx.globalOptions.selfListen && callbackToReturn.senderID === ctx.userID ? undefined : (function () { globalCallback(null, callbackToReturn); })();
							});
					} else callbackToReturn.delta = delta;
			
					if (ctx.globalOptions.autoMarkDelivery) markDelivery(ctx, api, callbackToReturn.threadID, callbackToReturn.messageID);

					return !ctx.globalOptions.selfListen && callbackToReturn.senderID === ctx.userID ? undefined : (function () { globalCallback(null, callbackToReturn); })();
				}
			}
			return;
		}
	}

	if (v.delta.class !== "NewMessage" && !ctx.globalOptions.listenEvents) return;
	switch (v.delta.class) {
		case "ReadReceipt":
			var fmtMsg;
			try {
				fmtMsg = utils.formatDeltaReadReceipt(v.delta);
			} catch (err) {
				return globalCallback({
					error: "Problem parsing message object. Please open an issue at https://github.com/VangBanLaNhat/fca-unofficial/issues.",
					detail: err,
					res: v.delta,
					type: "parse_error"
				});
			}
			return (function () { globalCallback(null, fmtMsg); })();
		case "AdminTextMessage":
			switch (v.delta.type) {
				case "joinable_group_link_mode_change":
				case "magic_words":
				case "change_thread_theme":
				case "change_thread_icon":
				case "change_thread_nickname":
				case "change_thread_admins":
				case "change_thread_approval_mode":
				case "group_poll":
				case "messenger_call_log":
				case "participant_joined_group_call":
					var fmtMsg;
					try {
						fmtMsg = utils.formatDeltaEvent(v.delta);
					} catch (err) {
						return globalCallback({
							error: "Problem parsing message object. Please open an issue at https://github.com/VangBanLaNhat/fca-unofficial/issues.",
							detail: err,
							res: v.delta,
							type: "parse_error"
						});
					}
					return (function () { globalCallback(null, fmtMsg); })();
				default:
					return;
			}
		//For group images
		case "ForcedFetch":
			if (!v.delta.threadKey) return;
			var mid = v.delta.messageId;
			var tid = v.delta.threadKey.threadFbId;
			if (mid && tid) {
				const form = {
					"av": ctx.globalOptions.pageID,
					"queries": JSON.stringify({
						"o0": {
							//This doc_id is valid as of March 25, 2020
							"doc_id": "2848441488556444",
							"query_params": {
								"thread_and_message_id": {
									"thread_id": tid.toString(),
									"message_id": mid,
								}
							}
						}
					})
				};

				defaultFuncs
					.post("https://www.facebook.com/api/graphqlbatch/", ctx.jar, form)
					.then(utils.parseAndCheckLogin(ctx, defaultFuncs))
					.then((resData) => {
						if (resData[resData.length - 1].error_results > 0) throw resData[0].o0.errors;

						if (resData[resData.length - 1].successful_results === 0) throw { error: "forcedFetch: there was no successful_results", res: resData };

						var fetchData = resData[0].o0.data.message;

						if (utils.getType(fetchData) == "Object") {
							log.info("forcedFetch", fetchData);
							switch (fetchData.__typename) {
								case "ThreadImageMessage":
									(!ctx.globalOptions.selfListen &&
										fetchData.message_sender.id.toString() === ctx.userID) ||
										!ctx.loggedIn ?
										undefined :
										(function () {
											globalCallback(null, {
												type: "change_thread_image",
												threadID: utils.formatID(tid.toString()),
												snippet: fetchData.snippet,
												timestamp: fetchData.timestamp_precise,
												author: fetchData.message_sender.id,
												image: {
													attachmentID: fetchData.image_with_metadata && fetchData.image_with_metadata.legacy_attachment_id,
													width: fetchData.image_with_metadata && fetchData.image_with_metadata.original_dimensions.x,
													height: fetchData.image_with_metadata && fetchData.image_with_metadata.original_dimensions.y,
													url: fetchData.image_with_metadata && fetchData.image_with_metadata.preview.uri
												}
											});
										})();
									break;
								case "UserMessage":
									log.info("ff-Return", {
										type: "message",
										senderID: utils.formatID(fetchData.message_sender.id),
										body: fetchData.message.text || "",
										threadID: utils.formatID(tid.toString()),
										messageID: fetchData.message_id,
										attachments: [{
											type: "share",
											ID: fetchData.extensible_attachment.legacy_attachment_id,
											url: fetchData.extensible_attachment.story_attachment.url,

											title: fetchData.extensible_attachment.story_attachment.title_with_entities.text,
											description: fetchData.extensible_attachment.story_attachment.description.text,
											source: fetchData.extensible_attachment.story_attachment.source,

											image: ((fetchData.extensible_attachment.story_attachment.media || {}).image || {}).uri,
											width: ((fetchData.extensible_attachment.story_attachment.media || {}).image || {}).width,
											height: ((fetchData.extensible_attachment.story_attachment.media || {}).image || {}).height,
											playable: (fetchData.extensible_attachment.story_attachment.media || {}).is_playable || false,
											duration: (fetchData.extensible_attachment.story_attachment.media || {}).playable_duration_in_ms || 0,

											subattachments: fetchData.extensible_attachment.subattachments,
											properties: fetchData.extensible_attachment.story_attachment.properties,
										}],
										mentions: {},
										timestamp: parseInt(fetchData.timestamp_precise),
										isGroup: (fetchData.message_sender.id != tid.toString())
									});
									globalCallback(null, {
										type: "message",
										senderID: utils.formatID(fetchData.message_sender.id),
										body: fetchData.message.text || "",
										threadID: utils.formatID(tid.toString()),
										messageID: fetchData.message_id,
										attachments: [{
											type: "share",
											ID: fetchData.extensible_attachment.legacy_attachment_id,
											url: fetchData.extensible_attachment.story_attachment.url,

											title: fetchData.extensible_attachment.story_attachment.title_with_entities.text,
											description: fetchData.extensible_attachment.story_attachment.description.text,
											source: fetchData.extensible_attachment.story_attachment.source,

											image: ((fetchData.extensible_attachment.story_attachment.media || {}).image || {}).uri,
											width: ((fetchData.extensible_attachment.story_attachment.media || {}).image || {}).width,
											height: ((fetchData.extensible_attachment.story_attachment.media || {}).image || {}).height,
											playable: (fetchData.extensible_attachment.story_attachment.media || {}).is_playable || false,
											duration: (fetchData.extensible_attachment.story_attachment.media || {}).playable_duration_in_ms || 0,

											subattachments: fetchData.extensible_attachment.subattachments,
											properties: fetchData.extensible_attachment.story_attachment.properties,
										}],
										mentions: {},
										timestamp: parseInt(fetchData.timestamp_precise),
										isGroup: (fetchData.message_sender.id != tid.toString())
									});
							}
						} else log.error("forcedFetch", fetchData);
					})
					.catch((err) => log.error("forcedFetch", err));
			}
			break;
		case "ThreadName":
		case "ParticipantsAddedToGroupThread":
		case "ParticipantLeftGroupThread":
			var formattedEvent;
			try {
				formattedEvent = utils.formatDeltaEvent(v.delta);
			} catch (err) {
				return log.error("Lỗi Nhẹ", err);
			}
			return (!ctx.globalOptions.selfListen && formattedEvent.author.toString() === ctx.userID) || !ctx.loggedIn ? undefined : (function () { globalCallback(null, formattedEvent); })();
	}
}


function markDelivery(ctx, api, threadID, messageID) {
	if (threadID && messageID) {
		api.markAsDelivered(threadID, messageID, (err) => {
			if (err) log.error("markAsDelivered", err);
			else {
				if (ctx.globalOptions.autoMarkRead) {
					api.markAsRead(threadID, (err) => {
						if (err) log.error("markAsDelivered", err);
					});
				}
			}
		});
	}
}


module.exports = function (defaultFuncs, api, ctx) {
	var globalCallback = identity;
	getSeqID = function getSeqID() {
		ctx.t_mqttCalled = false;
		defaultFuncs
			.post("https://www.facebook.com/api/graphqlbatch/", ctx.jar, form)
			.then(utils.parseAndCheckLogin(ctx, defaultFuncs))
			.then((resData) => {
				if (utils.getType(resData) != "Array") {
					throw { error: "Not logged in", res: resData };
				}
				if (resData && resData[resData.length - 1].error_results > 0) throw resData[0].o0.errors;
				if (resData[resData.length - 1].successful_results === 0) throw { error: "getSeqId: there was no successful_results", res: resData };
				if (resData[0].o0.data.viewer.message_threads.sync_sequence_id) {
					ctx.lastSeqId = resData[0].o0.data.viewer.message_threads.sync_sequence_id;
					listenMqtt(defaultFuncs, api, ctx, globalCallback);
				} else throw { error: "getSeqId: no sync_sequence_id found.", res: resData };
			})
			.catch((err) => {
				log.error("getSeqId", err);
				if (utils.getType(err) == "Object") ctx.loggedIn = false;
				return globalCallback(err);
			});
	};

	return function (callback) {
		class MessageEmitter extends EventEmitter {
			stopListening(callback) {
				callback = callback || (() => { });
				globalCallback = identity;
				ctx._stopListening = true;
				if (ctx.mqttClient) {
					ctx.mqttClient.unsubscribe("/webrtc");
					ctx.mqttClient.unsubscribe("/rtc_multi");
					ctx.mqttClient.unsubscribe("/onevc");
					ctx.mqttClient.publish("/browser_close", "{}");
					ctx.mqttClient.end(false, function (...data) {
						callback(data);
						ctx.mqttClient = undefined;
					});
				}
			}
		}

		var msgEmitter = new MessageEmitter();
		var rawCallback = (callback || function (error, message) {
			if (error) return msgEmitter.emit("error", error);
			msgEmitter.emit("message", message);
		});

		globalCallback = function (error, message) {
			return rawCallback(error, message);
		};

		//Reset some stuff
		if (!ctx.firstListen) ctx.lastSeqId = null;
		ctx.syncToken = undefined;
		ctx.t_mqttCalled = false;
		ctx._socketReady = false;
		ctx._fullyReadyEmitted = false;

		//Same request as getThreadList
		form = {
			"av": ctx.globalOptions.pageID,
			"queries": JSON.stringify({
				"o0": {
					"doc_id": "3336396659757871",
					"query_params": {
						"limit": 1,
						"before": null,
						"tags": ["INBOX"],
						"includeDeliveryReceipts": false,
						"includeSeqID": true
					}
				}
			})
		};

		if (!ctx.firstListen || !ctx.lastSeqId) getSeqID();
		else listenMqtt(defaultFuncs, api, ctx, globalCallback);
		ctx.firstListen = false;
		return msgEmitter;
	};
};