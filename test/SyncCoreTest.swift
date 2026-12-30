import Foundation

@main
struct CoreTest {
    static func main() async throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/Toronto")!
        let rule = Visibility(scheduled: true, periods: [
            Hours(days: [2,3,4,5], start: 540, end: 1020),
            Hours(days: [6], start: 480, end: 960)])
        func day(_ d: Int, _ hour: Int) -> Date {
            calendar.date(from: DateComponents(year: 2027,month: 1,day: d,hour: hour))!
        }
        precondition(rule.until(day(4,8),calendar: calendar) == nil)
        precondition(rule.until(day(4,9),calendar: calendar) == day(4,17))
        precondition(rule.until(day(8,8),calendar: calendar) == day(8,16))
        precondition(rule.until(day(8,16),calendar: calendar) == nil)
        precondition(rule.until(day(9,13),calendar: calendar) == nil)
        precondition(Visibility().until(day(9,13)) == .distantFuture)
        precondition(!Hours(days: []).valid && !Hours(start: 1200,end: 100).valid)
        precondition(title("⏰\nMeeting") == "⏰ Meeting")
        for address in ["http://example.org", "file:///tmp", "http://a:b@localhost", "http://127.0.0.1/x"] {
            precondition((try? ConnectionInfo(address: address).destination()) == nil)
        }
        var link = ConnectionInfo(address: "http://127.0.0.1:48790", calendars: ["one":rule,"two":Visibility()], lists:["a","b"])
        let restored = try JSONDecoder().decode(ConnectionInfo.self, from: JSONEncoder().encode(link))
        precondition(link == restored)
        if let line = readLine(), !line.isEmpty {
            link.key = line
            let snapshot = Snapshot(groceries:["🥬 Greens","Tea"],events:[
                Appointment(title:"⏰ Meeting", start:1800000000, end:1800000100, all_day:false, visible_until:1800000090)])
            try await Transport.upload(snapshot,to:link)
        }
        print("Sync core passed")
    }
}
