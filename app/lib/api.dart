import 'dart:convert';
import 'dart:typed_data';

import 'package:http/http.dart' as http;

const bffUrl = 'http://localhost:3000';

/// Where the BFF serves an uploaded file (image thumbnails, citation previews).
String fileUrl(String storagePath) => '$bffUrl/files/$storagePath';

typedef SseEvent = ({String event, Map<String, dynamic> data});
typedef NamedBytes = ({String name, Uint8List bytes});

/// 83500 -> "1:23" (same format the BFF uses in prompts)
String formatMs(num ms) => '${ms ~/ 60000}:${(ms ~/ 1000 % 60).toString().padLeft(2, '0')}';

class ApiException implements Exception {
  const ApiException(this.message);
  final String message;
  @override
  String toString() => message;
}

/// The app's only connection to the backend: the BFF's REST + SSE endpoints.
class Api {
  Api([http.Client? client]) : _client = client ?? http.Client();
  final http.Client _client;

  Future<List<Map<String, dynamic>>> listDocuments() async {
    final res = await _client.get(Uri.parse('$bffUrl/documents'));
    return (_json(res)['documents'] as List).cast<Map<String, dynamic>>();
  }

  // Bytes, not a file path: on the web there is no file system to point at.
  Future<void> upload(String filename, Uint8List bytes) async {
    final req = http.MultipartRequest('POST', Uri.parse('$bffUrl/documents'))
      ..files.add(http.MultipartFile.fromBytes('file', bytes, filename: filename));
    _json(await http.Response.fromStream(await _client.send(req)));
  }

  Future<void> deleteDocument(String id) async =>
      _json(await _client.delete(Uri.parse('$bffUrl/documents/$id')));

  /// Streams the answer as SSE events: status* -> transcript? -> meta -> token* -> done (or error).
  /// Multipart so an optional image and/or voice note can ride along with the question.
  /// [documentIds] limits retrieval to those documents; empty searches everything.
  Stream<SseEvent> chat(String text,
      {String? conversationId, NamedBytes? image, NamedBytes? audio, List<String> documentIds = const []}) async* {
    final req = http.MultipartRequest('POST', Uri.parse('$bffUrl/chat'))
      ..fields['text'] = text
      ..fields.addAll({'conversationId': ?conversationId})
      // Multipart fields are a flat string map: send the list comma-separated.
      ..fields.addAll({if (documentIds.isNotEmpty) 'documentIds': documentIds.join(',')});
    if (image != null) req.files.add(http.MultipartFile.fromBytes('image', image.bytes, filename: image.name));
    if (audio != null) req.files.add(http.MultipartFile.fromBytes('audio', audio.bytes, filename: audio.name));
    final res = await _client.send(req);
    if (res.statusCode >= 400) _json(await http.Response.fromStream(res));
    // Bytes arrive in arbitrary pieces: decode UTF-8 as a stream (a character can be split), then split into lines.
    yield* parseSse(res.stream.transform(utf8.decoder).transform(const LineSplitter()));
  }

  // Throws the BFF's error message for 4xx/5xx, otherwise returns the decoded JSON body.
  Map<String, dynamic> _json(http.Response res) {
    final body = res.body.isEmpty ? <String, dynamic>{} : jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode >= 400) throw ApiException('${body['message'] ?? 'HTTP ${res.statusCode}'}');
    return body;
  }
}

/// SSE framing: an event is an `event: name` line and a `data: {json}` line, finished by a blank line.
Stream<SseEvent> parseSse(Stream<String> lines) async* {
  String? event;
  String? data;
  await for (final line in lines) {
    if (line.startsWith('event: ')) {
      event = line.substring(7);
    } else if (line.startsWith('data: ')) {
      data = line.substring(6);
    } else if (line.isEmpty && data != null) {
      yield (event: event ?? 'message', data: jsonDecode(data) as Map<String, dynamic>);
      event = data = null;
    }
  }
}
