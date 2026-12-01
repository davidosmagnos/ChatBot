import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:rag_chat/api.dart';

void main() {
  test('parseSse dispatches one event per blank line and decodes JSON data', () async {
    final lines = Stream.fromIterable([
      'event: meta', 'data: {"conversationId":"c1"}', '',
      'event: token', r'data: {"t":"Hi\n\nthere"}', '', // newlines inside JSON don't break framing
      'event: done', 'data: {"citations":[]}', '',
    ]);
    final events = await parseSse(lines).toList();
    expect(events.map((e) => e.event), ['meta', 'token', 'done']);
    expect(events[0].data['conversationId'], 'c1');
    expect(events[1].data['t'], 'Hi\n\nthere');
  });

  test('Api.chat survives bytes split mid-line and mid-character', () async {
    final bytes = utf8.encode('event: token\ndata: {"t":"café"}\n\nevent: done\ndata: {"citations":[{"n":1}]}\n\n');
    final cut = bytes.indexOf(0xA9); // second byte of "é": split the multi-byte character across two network chunks
    final client = MockClient.streaming((req, body) async {
      final sent = await body.bytesToString(); // multipart/form-data
      expect(req.headers['content-type'], startsWith('multipart/form-data'));
      expect(sent, allOf(contains('name="text"\r\n\r\nhi'), contains('name="conversationId"\r\n\r\nc1'), contains('filename="p.png"')));
      return http.StreamedResponse(Stream.fromIterable([bytes.sublist(0, 5), bytes.sublist(5, cut), bytes.sublist(cut)]), 200);
    });
    final image = (name: 'p.png', bytes: Uint8List.fromList([1, 2, 3]));
    final events = await Api(client).chat('hi', conversationId: 'c1', image: image).toList();
    expect(events.map((e) => e.event), ['token', 'done']);
    expect(events[0].data['t'], 'café');
  });

  test('Api.chat sends documentIds comma-separated, and omits them when empty', () async {
    final sent = <String>[];
    final client = MockClient.streaming((req, body) async {
      sent.add(await body.bytesToString());
      return http.StreamedResponse(const Stream.empty(), 200);
    });
    await Api(client).chat('hi', documentIds: ['a', 'b']).toList();
    await Api(client).chat('hi').toList();
    expect(sent[0], contains('name="documentIds"\r\n\r\na,b'));
    expect(sent[1], isNot(contains('documentIds')));
  });

  test('formatMs', () {
    expect(formatMs(0), '0:00');
    expect(formatMs(47000), '0:47');
    expect(formatMs(83500), '1:23');
  });

  test('server errors surface the BFF message', () async {
    final client = MockClient((req) async => http.Response('{"message":"\\"text\\" is required","statusCode":400}', 400));
    expect(Api(client).chat('').toList(), throwsA(isA<ApiException>().having((e) => e.message, 'message', '"text" is required')));
  });
}
